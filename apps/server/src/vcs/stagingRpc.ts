import * as Effect from "effect/Effect";
import type { VcsStagingPathsInput, VcsStagingStatusInput } from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import type { GitStagingOperations } from "./GitStaging.ts";
import type { VcsStatusBroadcaster } from "./VcsStatusBroadcaster.ts";

export const makeStagingRpcHandlers = (
  git: GitStagingOperations,
  broadcaster: Pick<VcsStatusBroadcaster["Service"], "refreshLocalStatus">,
) => {
  // A full refresh can fetch and auto-pull, which index-only changes never need.
  const refreshAfter = <E>(cwd: string, change: Effect.Effect<void, E>) =>
    change.pipe(
      Effect.ensuring(
        broadcaster.refreshLocalStatus(cwd).pipe(Effect.ignoreCause({ log: true }), Effect.asVoid),
      ),
    );
  return {
    [WS_METHODS.vcsGetStagingStatus]: (input: VcsStagingStatusInput) => git.getStagingStatus(input),
    [WS_METHODS.vcsStagePaths]: (input: VcsStagingPathsInput) =>
      refreshAfter(input.cwd, git.stagePaths(input)),
    [WS_METHODS.vcsUnstagePaths]: (input: VcsStagingPathsInput) =>
      refreshAfter(input.cwd, git.unstagePaths(input)),
    [WS_METHODS.vcsDiscardPaths]: (input: VcsStagingPathsInput) =>
      refreshAfter(input.cwd, git.discardPaths(input)),
  };
};
