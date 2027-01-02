import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  type AgentEnvironmentOptions,
  SourceControlAccountUnavailableError,
} from "@t3tools/source-control-core/server/driver";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  type HostAccountChoice,
  decodeSourceControlHostSettings,
  hostAccountFor,
} from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as GitHubClient from "../shared/definition.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import {
  parseGitHubRemotes,
  parseMarkedRepositories,
  parseGitHubRepositorySelector,
  resolveGitHubRepository,
} from "./gitHubRepositoryResolution.ts";

const NONE: Readonly<Record<string, Redacted.Redacted<string>>> = {};

const hasRules = ({ owners = {}, repositories = {} }: HostAccountChoice) =>
  Object.keys(owners).length > 0 || Object.keys(repositories).length > 0;

const unavailable = (detail: string) => (cause: unknown) =>
  new SourceControlAccountUnavailableError({ detail, cause });

/**
 * `GH_TOKEN` for the login Settings choose; without one an agent's `gh` acts as its active login,
 * so an unavailable choice fails. Only on github.com and GHE.com: gh sends `GH_TOKEN` to any such
 * host a command names. A saved token is never handed over.
 */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const credentials = yield* GitHubCredentials.GitHubCredentials;
  const environment = yield* HostProcess.Environment;

  /** None when Git could not say; empty where there is no repository. */
  const gitRead = (cwd: string, args: ReadonlyArray<string>) =>
    sourceControlHost.process
      .run({
        operation: "GitHubAgentEnvironment.resolveRepository",
        command: "git",
        args,
        cwd,
        env: { LC_ALL: "C" },
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      })
      .pipe(
        Effect.option,
        Effect.map(
          Option.flatMap((result) =>
            result.exitCode === 0
              ? Option.some(result.stdout)
              : // `git config` finds nothing without a word.
                result.stderr.trim() === "" || /not a git repository/iu.test(result.stderr)
                ? Option.some("")
                : Option.none(),
          ),
        ),
      );

  return Effect.fn("GitHubAgentEnvironment.forCheckout")(function* (
    cwd: string,
    {
      destinations = [],
      project = Effect.succeed(null),
      variables = {},
      ignored,
    }: AgentEnvironmentOptions = {},
  ) {
    // A token set on the provider instance names who that agent is, except where a rule applies.
    const ownToken = variables.GH_TOKEN !== undefined || variables.GITHUB_TOKEN !== undefined;
    const { hosts } = yield* sourceControlHost.settings.getReadable.pipe(
      Effect.flatMap((settings) =>
        Effect.fromOption(
          decodeSourceControlHostSettings(
            GitHubClient.settings,
            settings.sourceControlHosts[GitHubClient.definition.kind],
          ),
        ),
      ),
      Effect.mapError(
        unavailable(
          "Could not read which GitHub account Settings choose for this repository. Check the server's settings and try again.",
        ),
      ),
    );
    // Runs on every turn start: don't spawn git unless a chosen login could apply.
    const choices = Object.entries(hosts).flatMap(([host, choice]) =>
      GitHubCredentials.isGitHubDotCom(host) ? [choice] : [],
    );
    const ruled = choices.some(hasRules);
    if (!ruled && (ownToken || choices.every(({ account }) => account === undefined))) return NONE;
    const [known, remotes, resolved] = yield* Effect.all(
      [
        project.pipe(Effect.option),
        gitRead(cwd, ["remote", "-v"]),
        gitRead(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
      ],
      { concurrency: 3 },
    );
    if (ruled && (Option.isNone(known) || Option.isNone(remotes) || Option.isNone(resolved))) {
      return yield* new SourceControlAccountUnavailableError({
        detail:
          "Git did not say which repository this is, so its GitHub account is unknown. Try again.",
      });
    }
    const listed = Option.getOrNull(known);
    const remoteLines = Option.getOrElse(remotes, () => "");
    const resolvedLines = Option.getOrElse(resolved, () => "");
    const defaultHost = (variables.GH_HOST ?? environment.GH_HOST ?? "github.com").toLowerCase();
    // Settings key a project's rule by the repository T3 Code lists it as, which gh can read
    // differently: behind an SSH host alias, or where GH_REPO names another repository.
    const instanceRepository = parseGitHubRepositorySelector(
      variables.GH_REPO?.trim() ?? "",
      defaultHost,
    );
    const checkout: ReadonlyArray<{ host: string; repository: string; secret?: boolean }> = [
      ...(listed === null ? [] : [listed]),
      ...[
        instanceRepository,
        variables.GH_REPO === undefined
          ? parseGitHubRepositorySelector(environment.GH_REPO?.trim() ?? "", defaultHost)
          : null,
        resolveGitHubRepository({
          remotes: remoteLines,
          resolved: resolvedLines,
          hostHint: undefined,
          defaultHost,
        }).locator,
        // The one marked for gh, which the pick above gives up on beside a remote on another host.
        ...parseMarkedRepositories(remoteLines, resolvedLines, defaultHost),
        // An agent can reach every remote; a push goes only where its destinations say.
        ...(destinations.length === 0 ? parseGitHubRemotes(remoteLines) : []),
      ].flatMap((locator) =>
        locator === null
          ? []
          : [
              {
                host: locator.host,
                repository: `${locator.owner}/${locator.name}`,
                // The provider's own variables can come from a secret, and errors are stored.
                secret: locator === instanceRepository,
              },
            ],
      ),
    ];
    const targetFor = (repositories: ReadonlyArray<(typeof checkout)[number]>) => {
      const candidates = repositories.map(({ host, repository, secret }) => ({
        host,
        repository,
        named: secret === true ? "The repository in this provider's GH_REPO" : repository,
        chosen: GitHubCredentials.isGitHubDotCom(host)
          ? hostAccountFor(hosts[host], repository)
          : undefined,
      }));
      // Any of them may have a rule; the host's default account is only about the first.
      const picked =
        candidates.find(({ chosen }) => chosen?.ruled) ?? (ownToken ? undefined : candidates[0]);
      return picked?.chosen && { ...picked, ...picked.chosen };
    };
    const targets =
      destinations.length === 0
        ? [targetFor(checkout)]
        : destinations.map((destination) => targetFor([destination, ...checkout]));
    const target = targets.find((candidate) => candidate?.ruled) ?? targets[0];
    // One push reaches every destination with one token.
    if (
      target?.ruled &&
      targets.some((other) => other?.account !== target.account || other.host !== target.host)
    ) {
      return yield* new SourceControlAccountUnavailableError({
        detail: `This remote pushes to several repositories, and ${target.named} uses the GitHub account ${target.account} while another does not. Push to them separately, or choose one account for all of them in Settings → Source control & issues.`,
      });
    }
    if (target === undefined) return NONE;
    // The server's own token, which the agent inherits, and a saved one, which it is never given,
    // both outrank the host's default account but not a rule.
    if (!target.ruled) {
      const saved = yield* credentials
        .saved(target.host, target.repository)
        .pipe(Effect.orElseSucceed(Option.none));
      if (
        Option.isSome(saved) ||
        GitHubCredentials.environmentToken(target.host, environment) !== null
      ) {
        return NONE;
      }
    }
    if (ignored !== undefined && (yield* ignored)) {
      // The host's default account restricts no repository to itself, as a rule does.
      if (!target.ruled) return NONE;
      return yield* new SourceControlAccountUnavailableError({
        detail: `${target.named} uses the GitHub account ${target.account}, but this provider cannot be given an account and would use its own. Choose another provider, or clear that account in Settings → Source control & issues.`,
      });
    }
    const credential = yield* credentials
      .get(target.host, target.repository, { loginOnly: true })
      .pipe(
        Effect.mapError((cause) =>
          unavailable(
            `${target.named} uses the GitHub account ${target.account}, which is unavailable. No other account was used. ${cause.message}`,
          )(cause),
        ),
      );
    return {
      GH_TOKEN: Redacted.make(Redacted.value(credential.token), {
        label: `${target.host}/${target.account}`,
      }),
    };
  });
});
