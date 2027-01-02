import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { GitCommandError } from "@t3tools/contracts/git";
import type { ReviewDiffFileContentsInput } from "@t3tools/contracts/review";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import { parseStagingStatus } from "./GitStaging.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-staging-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeTmpDir = (
  prefix = "git-vcs-driver-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped({ prefix }));
  });

const writeTextFile = (
  cwd: string,
  relativePath: string,
  contents: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const filePath = pathService.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(pathService.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, contents);
  });

const makeReviewDiffFileContentsInput = (
  cwd: string,
  overrides: Partial<Omit<ReviewDiffFileContentsInput, "cwd">> = {},
): ReviewDiffFileContentsInput => ({
  cwd,
  sourceKind: "working-tree",
  changeType: "change",
  baseRef: "HEAD",
  headRef: null,
  oldPath: "README.md",
  newPath: "README.md",
  ...overrides,
});

const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
): Effect.Effect<string, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({
      operation: "GitVcsDriver.test.git",
      cwd,
      args,
      ...(env ? { env } : {}),
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

const initRepoWithCommit = Effect.fnUntraced(function* (cwd: string) {
  yield* git(cwd, ["init"]);
  yield* git(cwd, ["config", "user.email", "test@test.com"]);
  yield* git(cwd, ["config", "user.name", "Test"]);
  yield* writeTextFile(cwd, "README.md", "# test\n");
  yield* git(cwd, ["add", "."]);
  yield* git(cwd, ["commit", "-m", "initial commit"]);
});

it.layer(layerTest)("git staging", (it) => {
  it.effect("commits the index as staged, with context limited to the staged version", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* writeTextFile(cwd, "a.txt", "staged version\n");
      yield* writeTextFile(cwd, "b.txt", "unstaged\n");
      yield* driver.stagePaths({ cwd, paths: ["a.txt"] });
      yield* writeTextFile(cwd, "a.txt", "later edit\n");

      const context = yield* driver.prepareCommitContext(cwd, "staged");
      assert.include(context?.stagedSummary ?? "", "a.txt");
      assert.notInclude(context?.stagedSummary ?? "", "b.txt");
      assert.include(context?.stagedPatch ?? "", "+staged version");
      assert.notInclude(context?.stagedPatch ?? "", "later edit");

      const indexTree = context?.indexTree;
      assert.isDefined(indexTree);
      yield* driver.commit(cwd, "Add a", "", { expectedIndexTree: indexTree });
      assert.equal(yield* git(cwd, ["show", "HEAD:a.txt"]), "staged version");
      assert.equal(yield* git(cwd, ["diff", "--name-only"]), "a.txt");
      assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "");
      assert.include(yield* git(cwd, ["status", "--porcelain"]), "?? b.txt");
    }),
  );

  it.effect("refuses a staged commit when the index changed after its message was prepared", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* writeTextFile(cwd, "a.txt", "a\n");
      yield* writeTextFile(cwd, "b.txt", "b\n");
      yield* driver.stagePaths({ cwd, paths: ["a.txt"] });
      const context = yield* driver.prepareCommitContext(cwd, "staged");
      yield* driver.stagePaths({ cwd, paths: ["b.txt"] });
      const indexTree = context?.indexTree;
      assert.isDefined(indexTree);

      const error = yield* driver
        .commit(cwd, "Add a", "", { expectedIndexTree: indexTree })
        .pipe(Effect.flip);
      assert.include(error.detail, "Staged changes changed");
      assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "initial commit");
    }),
  );

  it("caps each staging list on its own so unstaged files cannot hide staged ones", () => {
    const record = (xy: string, path: string) =>
      `1 ${xy} N... 100644 100644 100644 0000000 0000000 ${path}`;
    const status = parseStagingStatus(
      [record(".M", "a.txt"), record(".M", "b.txt"), record("M.", "c.txt")],
      1,
      (line) => line.split(" ").slice(8).join(" "),
    );
    assert.deepEqual(
      status.staged.map((file) => file.path),
      ["c.txt"],
    );
    assert.deepEqual(
      status.unstaged.map((file) => file.path),
      ["a.txt"],
    );
    assert.isTrue(status.truncated);
  });

  it.effect("lists staged and unstaged entries separately", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* writeTextFile(cwd, "old name.txt", "moved\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "add file to rename"]);
      yield* git(cwd, ["mv", "old name.txt", "new name.txt"]);
      yield* writeTextFile(cwd, "new name.txt", "moved\nand edited\n");
      yield* writeTextFile(cwd, "README.md", "# staged\n");
      yield* git(cwd, ["add", "README.md"]);
      yield* writeTextFile(cwd, "nested/untracked.txt", "new\n");

      const status = yield* driver.getStagingStatus({ cwd });

      assert.deepStrictEqual(status, {
        staged: [
          { path: "README.md", previousPath: null, change: "modified" },
          { path: "new name.txt", previousPath: "old name.txt", change: "renamed" },
        ],
        unstaged: [
          { path: "new name.txt", previousPath: null, change: "modified" },
          { path: "nested/untracked.txt", previousPath: null, change: "untracked" },
        ],
        truncated: false,
      });
    }),
  );

  it.effect("stages and unstages literal paths from a subdirectory", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const pathService = yield* Path.Path;
      yield* writeTextFile(cwd, "selected[1].txt", "literal\n");
      yield* writeTextFile(cwd, "selected1.txt", "pattern match\n");
      yield* writeTextFile(cwd, "nested/.keep", "");
      const nested = pathService.join(cwd, "nested");

      yield* driver.stagePaths({ cwd: nested, paths: ["selected[1].txt"] });
      assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "selected[1].txt");

      yield* driver.unstagePaths({ cwd: nested, paths: ["selected[1].txt"] });
      assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "");
    }),
  );

  it.effect("discards unstaged changes and keeps staged ones", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const pathService = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* writeTextFile(cwd, "README.md", "staged\n");
      yield* driver.stagePaths({ cwd, paths: ["README.md"] });
      yield* writeTextFile(cwd, "README.md", "staged then edited\n");
      yield* writeTextFile(cwd, "nested/new[1].txt", "untracked\n");
      yield* writeTextFile(cwd, "nested/new1.txt", "kept\n");
      yield* writeTextFile(cwd, "outside.txt", "untracked outside cwd\n");

      yield* driver.discardPaths({
        cwd: pathService.join(cwd, "nested"),
        paths: ["README.md", "nested/new[1].txt", "outside.txt"],
      });

      assert.equal(
        yield* fileSystem.readFileString(pathService.join(cwd, "README.md")),
        "staged\n",
      );
      assert.equal(
        yield* git(cwd, ["status", "--porcelain", "--untracked-files=all"]),
        "M  README.md\n?? nested/new1.txt",
      );
    }),
  );

  it.effect("unstages without a commit and keeps edits made after staging", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.initRepo({ cwd });
      yield* writeTextFile(cwd, "a.txt", "staged\n");
      yield* driver.stagePaths({ cwd, paths: ["a.txt"] });
      yield* writeTextFile(cwd, "a.txt", "edited again\n");

      yield* driver.unstagePaths({ cwd, paths: ["a.txt"] });

      assert.equal(yield* git(cwd, ["status", "--porcelain"]), "?? a.txt");
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      assert.equal(
        yield* fileSystem.readFileString(pathService.join(cwd, "a.txt")),
        "edited again\n",
      );
    }),
  );

  it.effect("reads staged and unstaged file contents from the index", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* writeTextFile(cwd, "README.md", "# staged\n");
      yield* git(cwd, ["add", "README.md"]);
      yield* writeTextFile(cwd, "README.md", "# worktree\n");

      const staged = yield* driver.getReviewDiffFileContents(
        makeReviewDiffFileContentsInput(cwd, { sourceKind: "staged" }),
      );
      const unstaged = yield* driver.getReviewDiffFileContents(
        makeReviewDiffFileContentsInput(cwd, { sourceKind: "unstaged" }),
      );

      assert.deepStrictEqual(staged, { oldContents: "# test\n", newContents: "# staged\n" });
      assert.deepStrictEqual(unstaged, {
        oldContents: "# staged\n",
        newContents: "# worktree\n",
      });
    }),
  );

  it.effect("changes the index revision when staging leaves working-tree totals unchanged", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* writeTextFile(cwd, "README.md", "# changed\n");
      const before = yield* driver.statusDetailsLocal(cwd);

      yield* driver.stagePaths({ cwd, paths: ["README.md"] });
      const after = yield* driver.statusDetailsLocal(cwd);

      assert.deepStrictEqual(after.workingTree, before.workingTree);
      assert.notEqual(after.indexRevision, before.indexRevision);
    }),
  );
});
