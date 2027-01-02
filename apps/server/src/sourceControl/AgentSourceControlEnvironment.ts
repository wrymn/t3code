import {
  type AgentEnvironmentOptions,
  SourceControlAccountUnavailableError,
} from "@t3tools/source-control-core/server/driver";
import { GitCommandError } from "@t3tools/contracts/git";
import { repositoryPathFromRemoteUrl } from "@t3tools/source-control-core/server/SourceControlProvider";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { SourceControlDrivers } from "./builtInDrivers.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

type Environment = Readonly<Record<string, Redacted.Redacted<string>>>;

/** What the forge of a checkout adds to the environment of the agents working in it. */
export class AgentSourceControlEnvironment extends Context.Service<
  AgentSourceControlEnvironment,
  {
    /** Fails when the account Settings chose for the repository there cannot act. */
    readonly forCheckout: (
      cwd: string,
      options?: Pick<AgentEnvironmentOptions, "variables" | "ignored"> & {
        /** Everywhere a push goes, for rules those repositories have. */
        readonly pushUrls?: ReadonlyArray<string>;
      },
    ) => Effect.Effect<Environment, SourceControlAccountUnavailableError>;
  }
>()("t3/sourceControl/AgentSourceControlEnvironment") {}

const NONE: Environment = {};

const isAccountUnavailable = Schema.is(SourceControlAccountUnavailableError);

/** The account refusal behind an adapter's error, which says what to do where the error does not. */
export function accountRefusalIn(error: unknown): SourceControlAccountUnavailableError | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && Predicate.isObject(current); depth += 1) {
    if (isAccountUnavailable(current)) return current;
    const { cause, payload }: { cause?: unknown; payload?: unknown } = current;
    current = cause ?? payload;
  }
  return undefined;
}

/** The repository a push URL names, if its host belongs to a known forge. */
function repositoryAt(url: string) {
  const kind = sourceControlDefinitions.recognizeRemote(url)?.kind;
  const host = parseGitRemoteHost(url)?.host.toLowerCase();
  const repository = repositoryPathFromRemoteUrl(url);
  return kind === undefined || kind === "unknown" || host === undefined || repository === null
    ? []
    : [{ kind, destination: { host, repository } }];
}

const none = AgentSourceControlEnvironment.of({
  forCheckout: Effect.fn("AgentSourceControlEnvironment.none")(function* () {
    return yield* Effect.succeed(NONE);
  }),
});

// Runtimes without source control, such as the CLI's, build the orchestration runtime too, so
// both services are optional here rather than requirements every such runtime must satisfy.
export const layer = Layer.effect(
  AgentSourceControlEnvironment,
  Effect.gen(function* () {
    const identities = yield* Effect.serviceOption(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
    );
    const drivers = yield* Effect.serviceOption(SourceControlDrivers);
    if (Option.isNone(identities) || Option.isNone(drivers)) {
      return none;
    }
    return AgentSourceControlEnvironment.of({
      forCheckout: Effect.fn("AgentSourceControlEnvironment.forCheckout")(function* (
        cwd,
        { pushUrls = [], ...agent } = {},
      ) {
        const pushed = pushUrls.flatMap(repositoryAt);
        // Remotes can change while an identity is cached, and with them the account.
        const project = identities.value.resolve(cwd, { refresh: true }).pipe(
          Effect.map((identity) => {
            const { provider, owner, name } = identity ?? {};
            return identity !== null && provider && owner && name
              ? {
                  host: sourceControlDefinitions.changeRequestHost(identity, provider),
                  repository: `${owner}/${name}`,
                }
              : null;
          }),
        );
        const environment: Record<string, Redacted.Redacted<string>> = {};
        for (const { kind, credentials } of sourceControlDefinitions.definitions) {
          if (credentials?.accountRules !== true) continue;
          const destinations = pushed.flatMap((push) =>
            push.kind === kind ? [push.destination] : [],
          );
          // A push only to other forges needs no account here.
          if (pushed.length > 0 && destinations.length === 0) continue;
          const driver = yield* drivers.value.get(kind);
          if (driver?.agentEnvironment === undefined) continue;
          Object.assign(
            environment,
            yield* driver.agentEnvironment(cwd, { ...agent, destinations, project }),
          );
        }
        return environment;
      }),
    });
  }),
);

/**
 * Wraps an effect so the pushes in it go out as the account Settings chose for the repository they
 * reach, or for the checkout. Such a push does not start when that account cannot act.
 */
export const makePushAsRepositoryAccount = Effect.gen(function* () {
  const accounts = yield* Effect.serviceOption(AgentSourceControlEnvironment);
  const git = yield* GitVcsDriver.GitVcsDriver;
  return Effect.provideService(
    GitVcsDriver.PushEnvironment,
    Effect.fnUntraced(function* (cwd, remote) {
      if (Option.isNone(accounts)) return NONE;
      const pushUrls =
        remote === undefined
          ? []
          : yield* git
              .execute({
                operation: "AgentSourceControlEnvironment.pushUrls",
                cwd,
                args: ["remote", "get-url", "--push", "--all", "--", remote],
                allowNonZeroExit: true,
              })
              .pipe(
                Effect.map((read) =>
                  // Git also takes a URL where a remote's name goes.
                  read.exitCode === 0
                    ? read.stdout.split(/\r?\n/u).filter((url) => url !== "")
                    : [remote],
                ),
              );
      return yield* accounts.value.forCheckout(cwd, { pushUrls }).pipe(
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "AgentSourceControlEnvironment.push",
              command: "git",
              cwd,
              detail: `Nothing was pushed. ${cause.message}`,
              cause,
            }),
        ),
      );
    }),
  );
});

/** For runtimes without source control, such as tests and the CLI. */
export const layerNone = Layer.succeed(AgentSourceControlEnvironment, none);
