import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";

import {
  checkoutHolderOf,
  isCheckoutSlot,
  orderCheckouts,
  selectMachineCheckout,
} from "@t3tools/client-runtime/state/checkout-holders";
import type { CheckoutOption, EnvironmentOption } from "../components/BranchToolbar.logic";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useCheckoutHolders, useProjects } from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { useClientSettings } from "./useSettings";

export function useLogicalProjectEnvironments(
  activeProject: EnvironmentProject | null,
  scratchDraft: boolean,
  /** An unsent chat can move machine, so each machine offers the chat's own folder of the repository. */
  unsentChat = false,
): readonly EnvironmentOption[] {
  const { environments } = useEnvironments();
  const allProjects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const holders = useCheckoutHolders();
  const checkoutOrder = useClientSettings((settings) => settings.checkoutOrder);

  if (!activeProject) return [];
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const envs: EnvironmentOption[] = [];
  let slots = false;
  const pushEnvironment = (
    environmentId: EnvironmentId,
    projectId: ProjectId | null,
    checkouts?: readonly CheckoutOption[],
    orderable = false,
  ) => {
    const environment = environmentById.get(environmentId) ?? null;
    envs.push({
      environmentId,
      projectId,
      label: environment?.label ?? environmentId,
      isPrimary: environmentId === primaryEnvironmentId,
      pinned: !orderable && environment?.pinned === true,
      machine: resolveEnvironmentMachineKind(environment?.serverConfig ?? null),
      ...(checkouts ? { checkouts } : {}),
      ...(orderable ? { orderable } : {}),
    });
  };
  if (scratchDraft) {
    for (const environment of environments) {
      const scratchRoot = availableScratchWorkspaceRoot(
        environment.connection.phase,
        environment.serverConfig,
      );
      if (scratchRoot === null && environment.environmentId !== activeProject.environmentId)
        continue;
      const scratchProject =
        environment.environmentId === activeProject.environmentId
          ? activeProject
          : allProjects.find(
              (p) =>
                p.environmentId === environment.environmentId && isScratchProject(p, scratchRoot),
            );
      pushEnvironment(environment.environmentId, scratchProject?.id ?? null);
    }
  } else {
    const logicalKey = deriveLogicalProjectKeyFromSettings(activeProject, projectGroupingSettings);
    const projectsByEnvironment = new Map<EnvironmentId, EnvironmentProject[]>();
    const group = allProjects.filter((p) => {
      const isActive = p.environmentId === activeProject.environmentId && p.id === activeProject.id;
      if (p.archivedAt != null && !isActive) return false;
      return deriveLogicalProjectKeyFromSettings(p, projectGroupingSettings) === logicalKey;
    });
    slots = group.some((p) => isCheckoutSlot(allProjects, p));
    const ordered = orderCheckouts(group, {
      slots,
      order: checkoutOrder,
      primaryEnvironmentId,
      environmentLabel: (environmentId) => environmentById.get(environmentId)?.label ?? "",
    });
    for (const p of ordered) {
      const projects = projectsByEnvironment.get(p.environmentId) ?? [];
      projects.push(p);
      projectsByEnvironment.set(p.environmentId, projects);
    }
    for (const [environmentId, projects] of projectsByEnvironment) {
      const preferred = selectMachineCheckout(activeProject, projects, holders, {
        sameFolder: unsentChat,
      });
      pushEnvironment(
        environmentId,
        preferred?.id ?? null,
        projects.map((p) => ({
          projectId: p.id,
          label: p.title,
          holder: checkoutHolderOf(holders, p),
        })),
        slots,
      );
    }
  }
  // Already in the user's order.
  if (slots) return envs;
  envs.sort((a, b) => {
    const aPinned = a.pinned === true;
    const bPinned = b.pinned === true;
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
  });
  return envs;
}
