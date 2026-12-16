import type { ProjectId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { effectiveSnoozed, type ThreadSnoozeShell } from "./threadSettled.ts";

export interface CheckoutHolder {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly working: boolean;
}

type CheckoutRef = { readonly environmentId: string; readonly id: ProjectId };

type HolderThread = ThreadSnoozeShell &
  Parameters<typeof isThreadWorking>[0] &
  Pick<
    EnvironmentThreadShell,
    | "environmentId"
    | "id"
    | "projectId"
    | "title"
    | "worktreePath"
    | "archivedAt"
    | "deletedAt"
    | "settledOverride"
    | "lineage"
    | "updatedAt"
  >;

/** "MBP 2" before "MBP 10". */
export const compareCheckoutLabels = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true });

const checkoutKey = (environmentId: string, projectId: string) => `${environmentId}\0${projectId}`;

/**
 * The open thread each checkout is lent to. A thread that runs in the project folder itself,
 * not a worktree, holds that folder until it is settled or snoozed: agents that drive the
 * checkout (play mode, branch switches) cannot share it.
 */
export function resolveCheckoutHolders(
  threads: ReadonlyArray<HolderThread>,
  now: string,
): ReadonlyMap<string, CheckoutHolder> {
  const holders = new Map<string, CheckoutHolder & { readonly updatedAt: string }>();
  for (const thread of threads) {
    if (
      thread.worktreePath !== null ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.settledOverride === "settled" ||
      thread.lineage.relationshipToParent === "subagent" ||
      effectiveSnoozed(thread, { now })
    ) {
      continue;
    }
    const key = checkoutKey(thread.environmentId, thread.projectId);
    const candidate = {
      threadId: thread.id,
      title: thread.title,
      working: isThreadWorking(thread),
      updatedAt: thread.updatedAt,
    };
    const current = holders.get(key);
    if (
      !current ||
      (candidate.working && !current.working) ||
      (candidate.working === current.working && candidate.updatedAt > current.updatedAt)
    ) {
      holders.set(key, candidate);
    }
  }
  return holders;
}

/** Holders as of the last thread change; a snooze that lapses since shows on the next one. */
export function makeCheckoutHoldersAtom(threads: Atom.Atom<ReadonlyArray<HolderThread>>) {
  return Atom.make((get) =>
    // oxlint-disable-next-line effecttsgo/global-date -- Snooze checks compare wall-clock ISO times.
    resolveCheckoutHolders(get(threads), new Date().toISOString()),
  );
}

export function checkoutHolderOf(
  holders: ReadonlyMap<string, CheckoutHolder>,
  checkout: CheckoutRef,
): CheckoutHolder | null {
  return holders.get(checkoutKey(checkout.environmentId, checkout.id)) ?? null;
}

/**
 * Where a new thread for `requested` should start: `requested` when nothing holds it, else the
 * first free checkout of the same repository, in `candidates` order. Falls back to `requested`
 * when every checkout is held.
 */
export function pickFreeCheckout<TCheckout extends CheckoutRef>(input: {
  readonly requested: TCheckout;
  readonly candidates: ReadonlyArray<TCheckout>;
  readonly holders: ReadonlyMap<string, CheckoutHolder>;
}): TCheckout {
  if (!checkoutHolderOf(input.holders, input.requested)) return input.requested;
  return (
    input.candidates.find((candidate) => !checkoutHolderOf(input.holders, candidate)) ??
    input.requested
  );
}
