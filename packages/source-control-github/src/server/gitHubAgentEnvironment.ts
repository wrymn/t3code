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
import * as Redacted from "effect/Redacted";

import * as GitHubClient from "../shared/definition.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import {
  parseGitHubRepositorySelector,
  resolveGitHubRepository,
} from "./gitHubRepositoryResolution.ts";

const NONE: Readonly<Record<string, Redacted.Redacted<string>>> = {};

const hasRules = ({ owners = {}, repositories = {} }: HostAccountChoice) =>
  Object.keys(owners).length > 0 || Object.keys(repositories).length > 0;

const UNIDENTIFIED =
  "Git did not say which repository this is, so its GitHub account is unknown. Try again.";

const unavailable = (detail: string) => (cause: unknown) =>
  new SourceControlAccountUnavailableError({ detail, cause });

/**
 * `GH_TOKEN` for the login Settings choose; without one an agent's `gh` acts as its active login,
 * so an unavailable choice fails. Only on github.com and GHE.com: gh sends `GH_TOKEN` to any such
 * host a command names. A saved token is never handed over; the chosen login is, in its place.
 */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const credentials = yield* GitHubCredentials.GitHubCredentials;
  const environment = yield* HostProcess.Environment;

  const gitRead = (cwd: string, args: ReadonlyArray<string>) =>
    sourceControlHost.process
      .run({
        operation: "GitHubAgentEnvironment.resolveRepository",
        command: "git",
        args,
        cwd,
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      })
      .pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout : "")),
        Effect.mapError(unavailable(UNIDENTIFIED)),
      );

  /** The repository `gh` would act on in `cwd`: GH_REPO, then the remotes. */
  const repositoryOf = Effect.fnUntraced(function* (cwd: string) {
    const defaultHost = (environment.GH_HOST ?? "github.com").toLowerCase();
    const override = environment.GH_REPO?.trim();
    const fromEnvironment = override ? parseGitHubRepositorySelector(override, defaultHost) : null;
    if (fromEnvironment !== null) return fromEnvironment;
    const [remotes, resolved] = yield* Effect.all(
      [
        gitRead(cwd, ["remote", "-v"]),
        gitRead(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
      ],
      { concurrency: 2 },
    );
    return resolveGitHubRepository({ remotes, resolved, hostHint: undefined, defaultHost }).locator;
  });

  return Effect.fn("GitHubAgentEnvironment.forCheckout")(function* (
    cwd: string,
    {
      destinations = [],
      project,
      unidentified = false,
      ownToken = false,
      ignored,
    }: AgentEnvironmentOptions = {},
  ) {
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
    const mayApply = Object.entries(hosts).some(
      ([host, choice]) =>
        GitHubCredentials.isGitHubDotCom(host) &&
        (choice.account !== undefined || hasRules(choice)),
    );
    if (!mayApply) return NONE;
    if (unidentified && Object.values(hosts).some(hasRules)) {
      return yield* new SourceControlAccountUnavailableError({ detail: UNIDENTIFIED });
    }
    const locator = yield* repositoryOf(cwd);
    // Settings key a project's rule by the repository T3 Code lists it as, which gh can read
    // differently: behind an SSH host alias, or where GH_REPO names another repository.
    const checkout = [
      ...(project === undefined ? [] : [project]),
      ...(locator === null
        ? []
        : [{ host: locator.host, repository: `${locator.owner}/${locator.name}` }]),
    ];
    const targetFor = (repositories: ReadonlyArray<(typeof checkout)[number]>) => {
      const candidates = repositories.flatMap(({ host, repository }) => {
        const chosen = GitHubCredentials.isGitHubDotCom(host)
          ? hostAccountFor(hosts[host], repository)
          : undefined;
        return chosen === undefined ? [] : [{ host, repository, ...chosen }];
      });
      return candidates.find(({ ruled }) => ruled) ?? (ownToken ? undefined : candidates.at(0));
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
        detail: `This remote pushes to several repositories, and ${target.repository} uses the GitHub account ${target.account} while another does not. Push to them separately, or choose one account for all of them in Settings → Source control & issues.`,
      });
    }
    // The agent inherits the server's own token, which outranks a pinned account but not a rule.
    if (
      target === undefined ||
      (!target.ruled && GitHubCredentials.environmentToken(target.host, environment) !== null)
    ) {
      return NONE;
    }
    if (ignored !== undefined && (yield* ignored)) {
      // The host's default account restricts no repository to itself, as a rule does.
      if (!target.ruled) return NONE;
      return yield* new SourceControlAccountUnavailableError({
        detail: `${target.repository} uses the GitHub account ${target.account}, but this provider cannot be given an account and would use its own. Choose another provider, or clear that account in Settings → Source control & issues.`,
      });
    }
    const credential = yield* credentials
      .get(target.host, target.repository, { loginOnly: true })
      .pipe(
        Effect.mapError((cause) =>
          unavailable(
            `${target.repository} uses the GitHub account ${target.account}, which is unavailable. No other account was used. ${cause.message}`,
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
