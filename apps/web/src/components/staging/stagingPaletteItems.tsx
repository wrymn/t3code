import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { useGT } from "gt-react";
import { GitCommitVerticalIcon } from "lucide-react";

import { useRightPanelStore } from "../../rightPanelStore";
import { recallCheckoutIsRepo } from "../ChatView.logic";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../CommandPalette.logic";

export function stagingPaletteItems(
  gt: ReturnType<typeof useGT>,
  thread:
    | Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId" | "worktreePath">
    | null
    | undefined,
  projectByKey: ReadonlyMap<string, { readonly workspaceRoot: string }>,
): ReadonlyArray<CommandPaletteActionItem> {
  if (!thread) return [];
  const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
  if (project === undefined) return [];
  const cwd = thread.worktreePath ?? project.workspaceRoot;
  // Same answer the panel's tab menu uses; unknown counts as a repository.
  if (recallCheckoutIsRepo(thread.environmentId, cwd) === false) return [];
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  return [
    {
      kind: "action",
      value: "action:open-staging",
      searchTerms: ["staging", "stage", "unstage", "commit", "git", "index"],
      title: gt`Open staging`,
      icon: <GitCommitVerticalIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "staging.toggle",
      run: async () => {
        useRightPanelStore.getState().open(threadRef, "staging");
      },
    },
  ];
}
