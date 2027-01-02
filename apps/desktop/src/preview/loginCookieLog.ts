import type { Cookie, Session } from "electron";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/**
 * A diagnostic for browser sign-ins that disappear: one JSON line per lost sign-in cookie, new
 * sign-in cookie, partition opened, and T3 cookie clear, in the partition's own directory beside
 * its `Cookies` file. Never records a cookie value.
 */
const encodeLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const LOG_FILE = "t3code-login-events.log";
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const LOGIN_COOKIE_PATTERN = /sess|sid|auth|login|logged|token|user|account|vses/i;

/** Who removed a cookie, for whoever reads the log next. */
const CAUSE_MEANING: Readonly<Record<string, string>> = {
  explicit: "removed by the app itself (T3 clear cookies, DevTools or an automation call)",
  "expired-overwrite":
    "removed by the site (Set-Cookie or JavaScript with a past expiry, a logout)",
  expired: "reached the expiry date the site gave it",
  evicted: "evicted by Chromium because the domain or jar hit its cookie limit",
};

const isLoopbackDomain = (domain: string | undefined): boolean => {
  const host = (domain ?? "").replace(/^\./, "").toLowerCase();
  return host === "localhost" || host.endsWith(".localhost") || /^127\.|^\[?::1\]?$/.test(host);
};

const expires = (cookie: Cookie) =>
  cookie.session || cookie.expirationDate === undefined
    ? "session"
    : DateTime.formatIso(DateTime.makeUnsafe(cookie.expirationDate * 1000));

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const writes = yield* Semaphore.make(1);

  // Cookie events arrive in Electron callbacks; a diagnostic must never fail the browser.
  const append = (session: Session, entry: Record<string, unknown>) => {
    if (!session.storagePath) return;
    const file = path.join(session.storagePath, LOG_FILE);
    runFork(
      Effect.gen(function* () {
        const at = DateTime.formatIso(yield* DateTime.now);
        const size = yield* fileSystem.stat(file).pipe(
          Effect.map((info) => Number(info.size)),
          Effect.orElseSucceed(() => 0),
        );
        if (size > MAX_LOG_BYTES) yield* fileSystem.rename(file, `${file}.1`);
        const line = yield* encodeLine({ at, ...entry });
        yield* fileSystem.writeFileString(file, `${line}\n`, { flag: "a" });
      }).pipe(writes.withPermits(1), Effect.ignore),
    );
  };

  /** `scope` is the environment id, or `[environmentId, profileId]` for a named profile. */
  const watch = (session: Session, scope: string) => {
    void session.cookies
      .get({})
      .then((cookies) => {
        const remote = cookies.filter((cookie) => !isLoopbackDomain(cookie.domain));
        append(session, {
          event: "partition-opened",
          scope,
          cookies: remote.length,
          loginCookies: remote
            .filter((cookie) => LOGIN_COOKIE_PATTERN.test(cookie.name))
            .map((cookie) => `${cookie.domain} ${cookie.name}`),
        });
      })
      .catch(() => undefined);
    session.cookies.on("changed", (_event, cookie, cause, removed) => {
      if (isLoopbackDomain(cookie.domain)) return;
      if (removed) {
        // An overwrite is a replacement; trackers expiring all day would bury the sign-ins.
        if (cause === "overwrite") return;
        if (cause !== "explicit" && !LOGIN_COOKIE_PATTERN.test(cookie.name)) return;
        append(session, {
          event: "cookie-removed",
          scope,
          domain: cookie.domain,
          name: cookie.name,
          cause,
          meaning: CAUSE_MEANING[cause] ?? cause,
          expires: expires(cookie),
        });
      } else if (cause === "inserted" && LOGIN_COOKIE_PATTERN.test(cookie.name)) {
        append(session, {
          event: "login-cookie-set",
          scope,
          domain: cookie.domain,
          name: cookie.name,
          expires: expires(cookie),
        });
      }
    });
  };

  return {
    watch: (session: Session, scope: string) => {
      try {
        watch(session, scope);
      } catch {
        // A diagnostic must never stop the browser from opening.
      }
    },
    cleared: (session: Session) => append(session, { event: "t3-cleared-cookies" }),
  };
});
