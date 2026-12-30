import type {
  AgentEnvironmentOptions,
  SourceControlAccountUnavailableError,
} from "@t3tools/source-control-core/server/driver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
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
      options?: Pick<AgentEnvironmentOptions, "ownToken">,
    ) => Effect.Effect<Environment, SourceControlAccountUnavailableError>;
  }
>()("t3/sourceControl/AgentSourceControlEnvironment") {}

const NONE: Environment = {};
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
      forCheckout: Effect.fn("AgentSourceControlEnvironment.forCheckout")(function* (cwd, options) {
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
        if (identity.value === null || provider === undefined) return NONE;
        const driver = yield* drivers.value.get(provider);
        if (driver?.agentEnvironment === undefined) return NONE;
        return yield* driver.agentEnvironment(cwd, {
          ...options,
          ...(owner && name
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

/** For runtimes without source control, such as tests and the CLI. */
export const layerNone = Layer.succeed(AgentSourceControlEnvironment, none);
