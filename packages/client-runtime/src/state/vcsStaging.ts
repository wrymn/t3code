import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";
import type { createVcsEnvironmentAtoms } from "./vcs.ts";
import { vcsCommandConcurrency, vcsCommandScheduler } from "./vcsCommandScheduler.ts";

type StagingTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly cwd: string };
};

/** Adds the staging panel's queries and index writes to the VCS atoms. */
export function withVcsStaging<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
  vcs: ReturnType<typeof createVcsEnvironmentAtoms<R, E>>,
) {
  // Status carries only index hashes and line totals, so an edit that keeps both
  // unchanged needs the explicit bump from a status refresh or an index write.
  const stagingBumps = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));
  const stagingKey = (target: StagingTarget) =>
    JSON.stringify([target.environmentId, target.input.cwd]);
  const bumpStaging = (target: StagingTarget, registry: AtomRegistry.AtomRegistry) =>
    Effect.sync(() => registry.update(stagingBumps(stagingKey(target)), (n) => n + 1));
  const stagingRevision = Atom.family((key: string) => {
    const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
    return Atom.make((get) => {
      const local = Option.getOrNull(
        AsyncResult.value(get(vcs.status({ environmentId, input: { cwd } }))),
      );
      const tree = local?.workingTree;
      return `${get(stagingBumps(key))}:${local?.indexRevision ?? ""}:${tree?.files.length ?? 0}:${tree?.insertions ?? 0}:${tree?.deletions ?? 0}:${local?.refName ?? ""}`;
    });
  });
  const stagingTrigger = (target: StagingTarget) => stagingRevision(stagingKey(target));
  return {
    ...vcs,
    refreshStatus: {
      ...vcs.refreshStatus,
      run: (
        registry: AtomRegistry.AtomRegistry,
        input: Parameters<typeof vcs.refreshStatus.run>[1],
      ) =>
        vcs.refreshStatus.run(registry, input).pipe(Effect.ensuring(bumpStaging(input, registry))),
    },
    stagingStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:vcs:staging-status",
      tag: WS_METHODS.vcsGetStagingStatus,
      refreshTrigger: stagingTrigger,
    }),
    stagingFileContents: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:vcs:staging-file-contents",
      tag: WS_METHODS.reviewGetDiffFileContents,
      refreshTrigger: stagingTrigger,
    }),
    stagePaths: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:stage-paths",
      tag: WS_METHODS.vcsStagePaths,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: bumpStaging,
    }),
    unstagePaths: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:unstage-paths",
      tag: WS_METHODS.vcsUnstagePaths,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: bumpStaging,
    }),
    discardPaths: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:discard-paths",
      tag: WS_METHODS.vcsDiscardPaths,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: bumpStaging,
    }),
  };
}
