import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import type { AgentEnvironmentOptions } from "@t3tools/source-control-core/server/driver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as GitHubAgentEnvironment from "./gitHubAgentEnvironment.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";

const forCheckout = (input: {
  readonly remote: string;
  readonly hosts: Record<
    string,
    { readonly account?: string; readonly owners?: Record<string, string> }
  >;
  readonly signedOut?: boolean;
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
              Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: run.args[0] === "remote" ? `origin\t${input.remote} (fetch)\n` : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
        }),
        Layer.succeed(
          GitHubCredentials.GitHubCredentials,
          GitHubCredentials.GitHubCredentials.of({
            get: (host, _repository, options) =>
              input.signedOut === true
                ? Effect.fail(
                    new GitHubCredentials.GitHubNotSignedInError({ host, account: "work" }),
                  )
                : Effect.succeed({
                    host,
                    fingerprint: "fp",
                    token: Redacted.make(options?.loginOnly === true ? "work-token" : "saved"),
                    source: "gh",
                    account: "work",
                  }),
            saved: () => Effect.succeedNone,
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
          options: { project: { host: "github.com", repository: "acme/web" } },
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
      const project = { host: "github.com", repository: "acme/web" };
      expect(yield* accountFor({})).toBe("github.com/elsewhere");
      expect(yield* accountFor({ project })).toBe("github.com/work");
      const destination = { host: "github.com", repository: "other/fork" };
      expect(yield* accountFor({ project, destination })).toBe("github.com/elsewhere");
      const unruled = { host: "github.com", repository: "free/fork" };
      expect(yield* accountFor({ project, destination: unruled })).toBe("github.com/work");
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

  it.effect("lets the agent's own or the server's token outrank a pinned login, never a rule", () =>
    Effect.gen(function* () {
      for (const own of [{ options: { ownToken: true } }, { server: { GH_TOKEN: "from-env" } }]) {
        expect(yield* forCheckout({ remote, hosts: pinned, ...own })).toEqual({});
        expect(yield* forCheckout({ remote, hosts: ruled, ...own })).toEqual(asWork);
        yield* Effect.flip(forCheckout({ remote, hosts: ruled, signedOut: true, ...own }));
      }
    }),
  );
});
