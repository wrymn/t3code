import * as Effect from "effect/Effect";
import {
  GitCommandError,
  type VcsStagingChange,
  type VcsStagingFile,
  type VcsStagingPathsInput,
  type VcsStagingStatusInput,
  type VcsStagingStatusResult,
} from "@t3tools/contracts/git";
import type {
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
} from "@t3tools/contracts/review";

import type { ExecuteGitResult } from "./GitVcsDriver.ts";

const STAGING_MAX_FILES = 5_000;
const STAGING_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export interface GitStagingOperations {
  readonly getStagingStatus: (
    input: VcsStagingStatusInput,
  ) => Effect.Effect<VcsStagingStatusResult, GitCommandError>;
  readonly stagePaths: (input: VcsStagingPathsInput) => Effect.Effect<void, GitCommandError>;
  readonly unstagePaths: (input: VcsStagingPathsInput) => Effect.Effect<void, GitCommandError>;
  /** Drops unstaged changes: tracked files return to the index, untracked files are deleted. */
  readonly discardPaths: (input: VcsStagingPathsInput) => Effect.Effect<void, GitCommandError>;
}

/** The parts of the Git driver core that staging runs on. */
interface GitStagingDriver {
  readonly executeGit: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: {
      readonly stdin?: string;
      readonly env?: NodeJS.ProcessEnv | undefined;
      readonly allowNonZeroExit?: boolean;
      readonly maxOutputBytes?: number;
      readonly fallbackErrorDetail?: string;
    },
  ) => Effect.Effect<ExecuteGitResult, GitCommandError>;
  readonly readWorktreeRoot: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
  readonly parsePorcelainPath: (record: string) => string | null;
}

const STAGING_CHANGE_BY_CODE: Record<string, VcsStagingChange> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type-changed",
};

/**
 * Splits `git status --porcelain=2 -z` records into index (X) and working-tree (Y) entries.
 * Caps each list on its own, so a flood of unstaged files cannot hide staged ones.
 */
export function parseStagingStatus(
  records: ReadonlyArray<string>,
  maxFilesPerList: number,
  parsePorcelainPath: (record: string) => string | null,
) {
  const staged: VcsStagingFile[] = [];
  const unstaged: VcsStagingFile[] = [];
  let truncated = false;
  const push = (list: VcsStagingFile[], file: VcsStagingFile) => {
    if (list.length >= maxFilesPerList) truncated = true;
    else list.push(file);
  };
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    const filePath = record.startsWith("! ") ? null : parsePorcelainPath(record);
    if (filePath === null) continue;
    const originalPath = record.startsWith("2 ") ? (records[++index] ?? null) : null;
    if (record.startsWith("? ")) {
      push(unstaged, { path: filePath, previousPath: null, change: "untracked" });
      continue;
    }
    if (record.startsWith("u ")) {
      push(unstaged, { path: filePath, previousPath: null, change: "conflicted" });
      continue;
    }
    const indexChange = STAGING_CHANGE_BY_CODE[record[2] ?? ""];
    const worktreeChange = STAGING_CHANGE_BY_CODE[record[3] ?? ""];
    const previousPathFor = (change: VcsStagingChange) =>
      change === "renamed" || change === "copied" ? originalPath : null;
    if (indexChange) {
      push(staged, {
        path: filePath,
        previousPath: previousPathFor(indexChange),
        change: indexChange,
      });
    }
    if (worktreeChange) {
      push(unstaged, {
        path: filePath,
        previousPath: previousPathFor(worktreeChange),
        change: worktreeChange,
      });
    }
  }
  return { staged, unstaged, truncated };
}

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Records carry index object ids and XY codes, so staging a file changes this value. */
export const stagingRevision = (statusRecords: ReadonlyArray<string>) =>
  fnv1aHex(statusRecords.filter((record) => record !== "" && !record.startsWith("#")).join("\0"));

export const makeGitStaging = (git: GitStagingDriver) => {
  const getStagingStatus: GitStagingOperations["getStagingStatus"] = Effect.fn("getStagingStatus")(
    function* ({ cwd }) {
      const result = yield* git.executeGit(
        "GitVcsDriver.getStagingStatus",
        cwd,
        ["status", "--porcelain=2", "-z", "--untracked-files=all"],
        { maxOutputBytes: STAGING_MAX_OUTPUT_BYTES },
      );
      const records = result.stdout.split("\0");
      // A cut-off final record is incomplete.
      if (result.stdoutTruncated) records.pop();
      const status = parseStagingStatus(records, STAGING_MAX_FILES, git.parsePorcelainPath);
      return { ...status, truncated: status.truncated || result.stdoutTruncated };
    },
  );

  // Status paths are repository-relative while cwd can be a subdirectory, and a literal
  // pathspec keeps names with glob characters from matching other files.
  const stagingPathspecArgs = (paths: ReadonlyArray<string>) => ({
    args: ["--pathspec-from-file=-", "--pathspec-file-nul"],
    stdin: paths.map((filePath) => `:(top,literal)${filePath}`).join("\0"),
  });

  const stagePaths: GitStagingOperations["stagePaths"] = Effect.fn("stagePaths")(function* (input) {
    const pathspec = stagingPathspecArgs(input.paths);
    yield* git.executeGit("GitVcsDriver.stagePaths", input.cwd, ["add", "-A", ...pathspec.args], {
      stdin: pathspec.stdin,
    });
  });

  const unstagePaths: GitStagingOperations["unstagePaths"] = Effect.fn("unstagePaths")(
    function* (input) {
      const pathspec = stagingPathspecArgs(input.paths);
      const head = yield* git.executeGit(
        "GitVcsDriver.unstagePaths.head",
        input.cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      );
      // Without a commit there is nothing to restore from; --cached keeps the working tree, and
      // --force allows files edited again after staging.
      const args =
        head.exitCode === 0
          ? ["restore", "--staged", ...pathspec.args]
          : ["rm", "--cached", "-r", "--force", "--quiet", ...pathspec.args];
      yield* git.executeGit("GitVcsDriver.unstagePaths", input.cwd, args, {
        stdin: pathspec.stdin,
      });
    },
  );

  const discardPaths: GitStagingOperations["discardPaths"] = Effect.fn("discardPaths")(
    function* (input) {
      // restore fails on a path git does not track, so untracked files go to clean instead.
      const listed = yield* git.executeGit(
        "GitVcsDriver.discardPaths.untracked",
        input.cwd,
        ["ls-files", "-z", "--full-name", "--others", "--exclude-standard", "--", ":/"],
        { maxOutputBytes: STAGING_MAX_OUTPUT_BYTES },
      );
      const untrackedInRepo = new Set(listed.stdout.split("\0"));
      const untracked = input.paths.filter((path) => untrackedInRepo.has(path));
      const tracked = input.paths.filter((path) => !untrackedInRepo.has(path));
      if (tracked.length > 0) {
        const pathspec = stagingPathspecArgs(tracked);
        yield* git.executeGit(
          "GitVcsDriver.discardPaths.restore",
          input.cwd,
          ["restore", "--worktree", ...pathspec.args],
          { stdin: pathspec.stdin },
        );
      }
      // clean never leaves its cwd, so it runs from the root. It has no --pathspec-from-file;
      // chunks keep each command line under Windows' limit.
      const root =
        untracked.length > 0 ? ((yield* git.readWorktreeRoot(input.cwd)) ?? input.cwd) : "";
      for (let start = 0; start < untracked.length; start += 100) {
        const chunk = untracked.slice(start, start + 100);
        yield* git.executeGit("GitVcsDriver.discardPaths.clean", root, [
          "clean",
          "--force",
          "--quiet",
          "--",
          ...chunk.map((path) => `:(top,literal)${path}`),
        ]);
      }
    },
  );

  const writeIndexTree = Effect.fn("GitVcsDriver.writeIndexTree")(function* (
    cwd: string,
    env?: NodeJS.ProcessEnv,
  ) {
    const result = yield* git.executeGit("GitVcsDriver.writeIndexTree", cwd, ["write-tree"], {
      env,
      fallbackErrorDetail: "Resolve merge conflicts in the staged files before committing.",
    });
    return result.stdout.trim();
  });

  /** Fails when the index no longer matches the tree a commit message was written for. */
  const requireIndexTree = Effect.fn("GitVcsDriver.requireIndexTree")(function* (
    cwd: string,
    expected: string | undefined,
  ) {
    if (expected === undefined || (yield* writeIndexTree(cwd)) === expected) return;
    return yield* new GitCommandError({
      operation: "GitVcsDriver.commit.indexChanged",
      command: "git commit",
      cwd,
      detail: "Staged changes changed while the commit message was generated. Commit again.",
    });
  });

  return {
    operations: { getStagingStatus, stagePaths, unstagePaths, discardPaths },
    writeIndexTree,
    requireIndexTree,
  };
};

type ReadReviewContents = (
  input: ReviewDiffFileContentsInput,
) => Effect.Effect<ReviewDiffFileContentsResult, GitCommandError>;

/** Serves staged and unstaged diffs, and leaves every other source to `readOther`. */
export const withStagedReviewContents = (
  readOther: ReadReviewContents,
  git: Pick<GitStagingDriver, "readWorktreeRoot"> & {
    readonly readReviewFileAtRevision: (
      input: ReviewDiffFileContentsInput,
      revision: string,
      relativePath: string,
    ) => Effect.Effect<string, GitCommandError>;
    readonly readWorkingTreeReviewFile: (
      input: ReviewDiffFileContentsInput,
      repositoryRoot: string,
    ) => Effect.Effect<string, GitCommandError>;
  },
): ReadReviewContents =>
  Effect.fn("GitVcsDriver.getStagedReviewContents")(function* (input) {
    if (input.sourceKind !== "staged" && input.sourceKind !== "unstaged") {
      return yield* readOther(input);
    }
    const staged = input.sourceKind === "staged";
    const readWorkingTree = Effect.gen(function* () {
      const root = yield* git.readWorktreeRoot(input.cwd);
      if (root === null) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.getReviewDiffFileContents",
          command: "git",
          cwd: input.cwd,
          detail: "Could not resolve the Git repository root.",
        });
      }
      return yield* git.readWorkingTreeReviewFile(input, root);
    });
    // An empty revision reads the index, as `git show :path` does.
    const [oldContents, newContents] = yield* Effect.all(
      [
        input.changeType === "new"
          ? Effect.succeed("")
          : git.readReviewFileAtRevision(input, staged ? "HEAD" : "", input.oldPath),
        input.changeType === "deleted"
          ? Effect.succeed("")
          : staged
            ? git.readReviewFileAtRevision(input, "", input.newPath)
            : readWorkingTree,
      ],
      { concurrency: 2 },
    );
    return { oldContents, newContents };
  });

/** Runs `ensureGit` before each staging operation. */
export const guardGitStaging = (
  git: GitStagingOperations,
  ensureGit: (operation: string, cwd: string) => Effect.Effect<void, GitCommandError>,
): GitStagingOperations => ({
  getStagingStatus: (input) =>
    Effect.andThen(ensureGit("getStagingStatus", input.cwd), git.getStagingStatus(input)),
  stagePaths: (input) => Effect.andThen(ensureGit("stagePaths", input.cwd), git.stagePaths(input)),
  unstagePaths: (input) =>
    Effect.andThen(ensureGit("unstagePaths", input.cwd), git.unstagePaths(input)),
  discardPaths: (input) =>
    Effect.andThen(ensureGit("discardPaths", input.cwd), git.discardPaths(input)),
});
