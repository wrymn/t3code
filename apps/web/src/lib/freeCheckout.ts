import {
  compareCheckoutLabels,
  pickFreeCheckout,
  resolveCheckoutHolders,
} from "@t3tools/client-runtime/state/checkout-holders";
import {
  deriveLogicalProjectKeyFromSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShells } from "../state/entities";
import { readPrimaryEnvironmentId } from "../state/environments";
import { environmentSummaries } from "../state/presentation";

/**
 * A new thread asked for in a checkout another open thread holds starts in a free checkout of
 * the same repository instead: this machine's first, then the other connected machines'.
 */
export function preferFreeCheckout(
  projectRef: ScopedProjectRef,
  projects: ReadonlyArray<EnvironmentProject>,
  groupingSettings: ProjectGroupingSettings,
): ScopedProjectRef {
  const requested = projects.find(
    (project) =>
      project.environmentId === projectRef.environmentId && project.id === projectRef.projectId,
  );
  if (!requested) return projectRef;
  const groupKey = deriveLogicalProjectKeyFromSettings(requested, groupingSettings);
  const connected = new Set(appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom));
  const primaryEnvironmentId = readPrimaryEnvironmentId();
  const candidates = projects
    .filter(
      (project) =>
        project.archivedAt == null &&
        connected.has(project.environmentId) &&
        deriveLogicalProjectKeyFromSettings(project, groupingSettings) === groupKey,
    )
    .toSorted(
      (a, b) =>
        Number(b.environmentId === primaryEnvironmentId) -
          Number(a.environmentId === primaryEnvironmentId) ||
        compareCheckoutLabels(a.title, b.title),
    );
  if (candidates.length < 2) return projectRef;
  const holders = resolveCheckoutHolders(readThreadShells(), new Date().toISOString());
  const target = pickFreeCheckout({ requested, candidates, holders });
  return scopeProjectRef(target.environmentId, target.id);
}
