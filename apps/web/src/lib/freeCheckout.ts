import {
  isCheckoutSlot,
  orderCheckouts,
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

import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShells } from "../state/entities";
import { readPrimaryEnvironmentId } from "../state/environments";
import { environmentPresentations, environmentSummaries } from "../state/presentation";

/**
 * A new thread asked for in a checkout another open thread holds starts in a free checkout of
 * the same repository instead, in the order the machine picker lists them.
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
  const group = projects.filter(
    (project) =>
      project.archivedAt == null &&
      connected.has(project.environmentId) &&
      deriveLogicalProjectKeyFromSettings(project, groupingSettings) === groupKey,
  );
  if (group.length < 2) return projectRef;
  const slots = group.some((project) => isCheckoutSlot(projects, project));
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const candidates = orderCheckouts(group, {
    slots,
    order: getClientSettings().checkoutOrder,
    primaryEnvironmentId: readPrimaryEnvironmentId(),
    environmentLabel: (environmentId) => presentations.get(environmentId)?.entry.target.label ?? "",
  });
  const holders = resolveCheckoutHolders(readThreadShells(), projects, new Date().toISOString());
  const target = pickFreeCheckout({ slots, requested, candidates, holders });
  return scopeProjectRef(target.environmentId, target.id);
}
