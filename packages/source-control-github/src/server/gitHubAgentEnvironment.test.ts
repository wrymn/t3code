import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import {
  type AgentEnvironmentOptions,
  SourceControlAccountUnavailableError,
} from "@t3tools/source-control-core/server/driver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as GitHubAgentEnvironment from "./gitHubAgentEnvironment.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";

const forCheckout = (input: {
  /** `origin`, then `upstream`. */
  readonly remote: string | ReadonlyArray<string>;
  readonly hosts: Record<
    string,
    { readonly account?: string; readonly owners?: Record<string, string> }
  >;
  readonly signedOut?: boolean;
  /** What `git remote -v` prints as it fails. */
  readonly gitError?: string;
  /** Fails only the read of the remote `gh repo set-default` marked. */
  readonly markError?: string;
  readonly marked?: string;
  readonly savedToken?: boolean;
  readonly gitRuns?: Array<string>;
  readonly server?: Readonly<Record<string, string>>;
  readonly options?: AgentEnvironmentOptions;
}) =>
  Effect.gen(function* () {
    const make = yield* GitHubAgentEnvironment.make;
    const environment = yield* make("/repo", input.options);
    return Object.fromEntries(
      Object.entries(environment).map(([name, value]) => [
        name,
        { token: Redacted.value(value), account: value.label },
      ]),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        TestSourceControlHost.layer({
          settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
            sourceControlHosts: {
              github: {
                hosts: Object.fromEntries(
                  Object.entries(input.hosts).map(([host, choice]) => [
                    host,
                    { enabled: true, ...choice },
                  ]),
                ),
              },
            },
          }),
          process: {
            run: (run) =>
              Effect.sync(() => {
                input.gitRuns?.push(run.args.join(" "));
                const error =
                  input.gitError ?? (run.args[0] === "config" ? input.markError : undefined);
                const failed = error !== undefined;
                return {
                  exitCode: ChildProcessSpawner.ExitCode(failed ? 128 : 0),
                  stdout:
                    run.args[0] === "remote" && !failed
                      ? [input.remote]
                          .flat()
                          .map((url, at) => `${at === 0 ? "origin" : "upstream"}\t${url} (fetch)\n`)
                          .join("")
                      : failed
                        ? ""
                        : (input.marked ?? ""),
                  stderr: error ?? "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                };
              }),
          },
        }),
        Layer.succeed(
          GitHubCredentials.GitHubCredentials,
          GitHubCredentials.GitHubCredentials.of({
            hasRule: () => Effect.succeed(false),
            get: (host, repository, options) =>
              input.signedOut === true
                ? Effect.fail(
                    new GitHubCredentials.GitHubNotSignedInError({ host, account: "work" }),
                  )
                : Effect.succeed({
                    host,
                    fingerprint: "fp",
                    // Only the repository a rule names yields the login's token.
                    token: Redacted.make(
                      options?.loginOnly === true && repository?.startsWith("acme/")
                        ? "work-token"
                        : `other-token-for-${repository}`,
                    ),
                    source: "gh",
                    account: "work",
                  }),
            saved: (host) =>
              input.savedToken === true
                ? Effect.succeedSome({
                    host,
                    fingerprint: "saved",
                    token: Redacted.make("saved"),
                    source: "settings",
                  })
                : Effect.succeedNone,
            fingerprint: () => Effect.succeed("fp"),
            invalidate: () => Effect.void,
          }),
        ),
      ),
    ),
    Effect.provideService(HostProcess.Environment, input.server ?? {}),
  );

const remote = "https://github.com/acme/web.git";
const ruled = { "github.com": { owners: { acme: "work" } } };
const pinned = { "github.com": { account: "work" } };
const asWork = { GH_TOKEN: { token: "work-token", account: "github.com/work" } };

describe("GitHubAgentEnvironment", () => {
  it.effect("hands an agent the login Settings chose for the checkout's repository", () =>
    Effect.gen(function* () {
      expect(yield* forCheckout({ remote, hosts: ruled })).toEqual(asWork);
      expect(yield* forCheckout({ remote, hosts: pinned })).toEqual(asWork);
      // An SSH host alias hides the repository from gh, though not from the project's own rule.
      expect(
        yield* forCheckout({
          remote: "git@work-alias:acme/web.git",
          hosts: ruled,
          options: { project: Effect.succeed({ host: "github.com", repository: "acme/web" }) },
        }),
      ).toEqual(asWork);
      // gh would send GH_TOKEN to any github.com-like host; an Enterprise Server keeps its own.
      expect(
        yield* forCheckout({
          remote: "https://ghe.example.test/acme/web.git",
          hosts: { "ghe.example.test": { owners: { acme: "work" } } },
        }),
      ).toEqual({});
    }),
  );

  it.effect("leaves the agent's own gh login alone where nothing is chosen", () =>
    Effect.gen(function* () {
      expect(yield* forCheckout({ remote, hosts: {}, signedOut: true })).toEqual({});
      expect(
        yield* forCheckout({
          remote: "https://github.com/other/web.git",
          hosts: ruled,
          signedOut: true,
        }),
      ).toEqual({});
    }),
  );

  it.effect("fails rather than leave an agent on the active login when the choice is gone", () =>
    Effect.gen(function* () {
      for (const hosts of [ruled, pinned]) {
        const error = yield* Effect.flip(forCheckout({ remote, hosts, signedOut: true }));
        expect(error._tag).toBe("SourceControlAccountUnavailableError");
        expect(error.message).toContain("acme/web uses the GitHub account work");
        expect(error.message).toContain("gh auth login --hostname github.com");
        expect(error.message).toContain("pick another in Settings");
      }
    }),
  );

  it.effect("follows the push destination's rule, then the project's, before GH_REPO's", () =>
    Effect.gen(function* () {
      const hosts = { "github.com": { owners: { acme: "work", other: "elsewhere" } } };
      const accountFor = (options: AgentEnvironmentOptions) =>
        forCheckout({ remote, hosts, options, server: { GH_REPO: "other/web" } }).pipe(
          Effect.map((environment) => environment.GH_TOKEN?.account),
        );
      const project = Effect.succeed({ host: "github.com", repository: "acme/web" });
      expect(yield* accountFor({})).toBe("github.com/elsewhere");
      expect(yield* accountFor({ project })).toBe("github.com/work");
      const destination = { host: "github.com", repository: "other/fork" };
      expect(yield* accountFor({ project, destinations: [destination] })).toBe(
        "github.com/elsewhere",
      );
      const unruled = { host: "github.com", repository: "free/fork" };
      expect(yield* accountFor({ project, destinations: [unruled] })).toBe("github.com/work");
    }),
  );

  it.effect("finds a rule behind a GH_REPO that names another repository", () =>
    Effect.gen(function* () {
      const server = { GH_REPO: "free/web" };
      expect(yield* forCheckout({ remote, hosts: ruled, server })).toEqual(asWork);
      // The project is no longer the repository it was last listed as.
      const project = Effect.succeed({ host: "github.com", repository: "free/web" });
      expect(yield* forCheckout({ remote, hosts: ruled, options: { project } })).toEqual(asWork);
    }),
  );

  it.effect("finds a rule behind the provider's own GH_REPO and behind any remote", () =>
    Effect.gen(function* () {
      const elsewhere = "https://github.com/free/web.git";
      const variables = { GH_REPO: "acme/web", GH_TOKEN: "own" };
      const viaRepo = { remote: elsewhere, hosts: ruled, options: { variables } };
      expect(yield* forCheckout(viaRepo)).toEqual(asWork);
      // Its value can come from a secret, so the refusal does not repeat it.
      const refused = yield* Effect.flip(forCheckout({ ...viaRepo, signedOut: true }));
      expect(refused.message).toContain("The repository in this provider's GH_REPO uses");
      expect(refused.message).not.toContain("acme");

      // gh's own mark names the parent, whatever else is among the remotes.
      const marked = "remote.origin.gh-resolved acme/web\n";
      const mirror = "https://gitlab.com/free/web.git";
      const viaMark = { remote: [elsewhere, mirror], hosts: ruled, marked };
      expect(yield* forCheckout(viaMark)).toEqual(asWork);
      yield* Effect.flip(forCheckout({ ...viaMark, signedOut: true }));
      // The mark is about its own remote's host, whose rules are not github.com's.
      const onGhe = { remote: ["https://acme.ghe.com/me/web.git", mirror], marked };
      const { "github.com": rule } = ruled;
      expect(yield* forCheckout({ ...onGhe, hosts: { "acme.ghe.com": rule } })).toEqual({
        GH_TOKEN: { token: "work-token", account: "acme.ghe.com/work" },
      });
      expect(yield* forCheckout({ ...onGhe, hosts: ruled, signedOut: true })).toEqual({});

      // gh reads `upstream` as the repository, while an agent can still push to `origin`.
      const remotes = [remote, elsewhere];
      expect(yield* forCheckout({ remote: remotes, hosts: ruled })).toEqual(asWork);
      yield* Effect.flip(forCheckout({ remote: remotes, hosts: ruled, signedOut: true }));
      const destinations = [{ host: "github.com", repository: "free/web" }];
      expect(
        yield* forCheckout({ remote: remotes, hosts: ruled, options: { destinations } }),
      ).toEqual({});
    }),
  );

  it.effect("refuses a push whose destinations need different accounts", () =>
    Effect.gen(function* () {
      const hosts = { "github.com": { owners: { acme: "work", other: "elsewhere" } } };
      const at = (repository: string) => ({ host: "github.com", repository });
      const pushTo = (...destinations: ReadonlyArray<string>) =>
        forCheckout({
          remote: "https://github.com/free/web.git",
          hosts,
          options: { destinations: destinations.map(at) },
        });
      expect(yield* pushTo("acme/web", "acme/mirror")).toEqual(asWork);
      expect(yield* pushTo("free/web", "free/mirror")).toEqual({});
      for (const mixed of [
        ["acme/web", "other/web"],
        ["free/web", "acme/web"],
      ]) {
        const error = yield* Effect.flip(pushTo(...mixed));
        expect(error.message).toContain("pushes to several repositories");
      }
    }),
  );

  it.effect("refuses a checkout Git could not identify only where a rule could apply", () =>
    Effect.gen(function* () {
      const server = { GH_REPO: "free/web" };
      const timedOut = new SourceControlAccountUnavailableError({ detail: "Git timed out." });
      const unread = { options: { project: Effect.fail(timedOut) }, server };
      const failing = { gitError: "fatal: detected dubious ownership in repository", server };
      const unmarked = { markError: "error: could not lock config file", server };
      for (const broken of [unread, failing, unmarked]) {
        const error = yield* Effect.flip(forCheckout({ remote, hosts: ruled, ...broken }));
        expect(error.message).toContain("its GitHub account is unknown");
        expect(yield* forCheckout({ remote, hosts: pinned, ...broken })).toMatchObject({
          GH_TOKEN: { account: "github.com/work" },
        });
        expect(yield* forCheckout({ remote, hosts: {}, ...broken })).toEqual({});
      }
      const noRepository = { gitError: "fatal: not a git repository (or any parent): .git" };
      expect(yield* forCheckout({ remote, hosts: ruled, ...noRepository })).toEqual({});
    }),
  );

  it.effect("refuses a rule's account to an agent that cannot be given one", () =>
    Effect.gen(function* () {
      const options = { ignored: Effect.succeed(true) };
      const error = yield* Effect.flip(forCheckout({ remote, hosts: ruled, options }));
      expect(error.message).toContain("Choose another provider");
      expect(yield* forCheckout({ remote, hosts: pinned, options })).toEqual({});
      expect(yield* forCheckout({ remote, hosts: {}, options })).toEqual({});
    }),
  );

  it.effect("fails when the saved account rules cannot be read", () =>
    Effect.gen(function* () {
      const hosts = { "github.com": { owners: "work" } } as never;
      const error = yield* Effect.flip(forCheckout({ remote, hosts }));
      expect(error.message).toContain("Could not read which GitHub account");
    }),
  );

  it.effect(
    "lets the agent's own, the server's or a saved token outrank a pinned login, never a rule",
    () =>
      Effect.gen(function* () {
        for (const own of [
          { options: { variables: { GH_TOKEN: "own" } } },
          { options: { variables: { GITHUB_TOKEN: "own" } } },
          { server: { GH_TOKEN: "from-env" } },
          { savedToken: true },
        ]) {
          expect(yield* forCheckout({ remote, hosts: pinned, ...own })).toEqual({});
          expect(yield* forCheckout({ remote, hosts: ruled, ...own })).toEqual(asWork);
          yield* Effect.flip(forCheckout({ remote, hosts: ruled, signedOut: true, ...own }));
        }
        const gitRuns: Array<string> = [];
        yield* forCheckout({
          remote,
          hosts: pinned,
          options: { variables: { GH_TOKEN: "own" } },
          gitRuns,
        });
        expect(gitRuns).toEqual([]);
      }),
  );
});
