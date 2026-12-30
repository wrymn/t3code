import type {
  AgentEnvironmentOptions,
  SourceControlAccountUnavailableError,
} from "@t3tools/source-control-core/server/driver";
import { GitCommandError } from "@t3tools/contracts/git";
import { repositoryPathFromRemoteUrl } from "@t3tools/source-control-core/server/SourceControlProvider";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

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
      options?: Pick<AgentEnvironmentOptions, "ownToken" | "ignored"> & {
        /** Everywhere a push goes, for rules those repositories have. */
        readonly pushUrls?: ReadonlyArray<string>;
      },
    ) => Effect.Effect<Environment, SourceControlAccountUnavailableError>;
  }
>()("t3/sourceControl/AgentSourceControlEnvironment") {}

const NONE: Environment = {};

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
        const identity = yield* identities.value.resolve(cwd).pipe(Effect.option);
        const unidentified = Option.isNone(identity);
        const { provider, owner, name } = Option.getOrNull(identity) ?? {};
        const kinds = new Set(
          pushed.length > 0
            ? pushed.map(({ kind }) => kind)
            : unidentified
              ? // Any forge with account rules may have one for this checkout.
                sourceControlDefinitions.definitions.flatMap(({ kind, credentials }) =>
                  credentials?.accountRules === true ? [kind] : [],
                )
              : provider === undefined
                ? []
                : [provider],
        );
        const environment: Record<string, Redacted.Redacted<string>> = {};
        for (const kind of kinds) {
          const driver = yield* drivers.value.get(kind);
          if (driver?.agentEnvironment === undefined) continue;
          const added = yield* driver.agentEnvironment(cwd, {
            ...agent,
            unidentified,
            destinations: pushed.flatMap((push) => (push.kind === kind ? [push.destination] : [])),
            ...(Option.isSome(identity) &&
            identity.value !== null &&
            provider === kind &&
            owner &&
            name
              ? {
                  project: {
                    host: sourceControlDefinitions.changeRequestHost(identity.value, provider),
                    repository: `${owner}/${name}`,
                  },
                }
              : {}),
          });
          Object.assign(environment, added);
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
