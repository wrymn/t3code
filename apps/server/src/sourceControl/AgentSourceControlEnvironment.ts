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
        /** Where a push goes, for a rule its repository has or a checkout listed as none. */
        readonly pushUrl?: string | undefined;
      },
    ) => Effect.Effect<Environment, SourceControlAccountUnavailableError>;
  }
>()("t3/sourceControl/AgentSourceControlEnvironment") {}

const NONE: Environment = {};

/** The repository a push URL names, when its host belongs to a known forge. */
function repositoryAt(url: string | undefined) {
  if (url === undefined) return undefined;
  const kind = sourceControlDefinitions.recognizeRemote(url)?.kind;
  const host = parseGitRemoteHost(url)?.host.toLowerCase();
  const repository = repositoryPathFromRemoteUrl(url);
  return kind === undefined || kind === "unknown" || host === undefined || repository === null
    ? undefined
    : { kind, destination: { host, repository } };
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
        { pushUrl, ...agent } = {},
      ) {
        const pushed = repositoryAt(pushUrl);
        const options: AgentEnvironmentOptions = {
          ...agent,
          ...(pushed === undefined ? {} : { destination: pushed.destination }),
        };
        const identity = yield* identities.value.resolve(cwd).pipe(Effect.option);
        if (Option.isNone(identity)) {
          // Git did not answer, so any forge with account rules may have one for this checkout.
          const environment: Record<string, Redacted.Redacted<string>> = {};
          for (const { kind, credentials } of sourceControlDefinitions.definitions) {
            if (credentials?.accountRules !== true) continue;
            const driver = yield* drivers.value.get(kind);
            Object.assign(
              environment,
              yield* driver?.agentEnvironment?.(cwd, options) ?? Effect.succeed(NONE),
            );
          }
          return environment;
        }
        const { provider, owner, name } = identity.value ?? {};
        const kind = pushed?.kind ?? provider;
        if (kind === undefined) return NONE;
        const driver = yield* drivers.value.get(kind);
        if (driver?.agentEnvironment === undefined) return NONE;
        return yield* driver.agentEnvironment(cwd, {
          ...options,
          ...(identity.value !== null && provider === kind && owner && name
            ? {
                project: {
                  host: sourceControlDefinitions.changeRequestHost(identity.value, provider),
                  repository: `${owner}/${name}`,
                },
              }
            : {}),
        });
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
      const url =
        remote === undefined
          ? undefined
          : yield* (
              git
                .execute({
                  operation: "AgentSourceControlEnvironment.pushUrl",
                  cwd,
                  args: ["remote", "get-url", "--push", "--", remote],
                  allowNonZeroExit: true,
                })
                // Git also takes a URL where a remote's name goes.
                .pipe(Effect.map((read) => (read.exitCode === 0 ? read.stdout.trim() : remote)))
            );
      return yield* accounts.value.forCheckout(cwd, { pushUrl: url }).pipe(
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
