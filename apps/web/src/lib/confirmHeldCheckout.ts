import {
  checkoutHolderOf,
  isCheckoutSlot,
  resolveCheckoutHolders,
} from "@t3tools/client-runtime/state/checkout-holders";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { getMessages, msg } from "gt-react";

import { requestConfirmDialog } from "../confirmDialog";
import { readProjects, readThreadShells } from "../state/entities";

/**
 * Asks before a new thread starts in a checkout slot another open thread holds. True when the
 * checkout is free, is not a slot, or the user starts anyway.
 */
export async function confirmHeldCheckout(
  project: EnvironmentProject,
  openThread: (threadId: ThreadId) => void,
): Promise<boolean> {
  const projects = readProjects();
  if (!isCheckoutSlot(projects, project)) return true;
  const holder = checkoutHolderOf(
    resolveCheckoutHolders(readThreadShells(), projects, new Date().toISOString()),
    project,
  );
  if (!holder) return true;
  const m = await getMessages();
  const { title } = holder;
  const question = m(msg`Start in ${{ checkout: project.title }} anyway?`);
  const reason = holder.working
    ? m(msg`"${{ title }}" is working there now. Two agents in one checkout cause conflicts.`)
    : m(msg`"${{ title }}" is still open there and may have unfinished changes.`);
  const confirmation = requestConfirmDialog(`${question}\n${reason}`, {
    confirmLabel: m(msg("Start anyway")),
    alternative: { label: m(msg("Open that thread")), onSelect: () => openThread(holder.threadId) },
  });
  return (await confirmation) ?? true;
}
