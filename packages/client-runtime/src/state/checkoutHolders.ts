import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { findSameRepositoryFolderProject } from "./projectGrouping.ts";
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
    | "handoff"
  >;

/** "MBP 2" before "MBP 10". */
export const compareCheckoutLabels = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true });

const checkoutKey = (environmentId: string, projectId: string) => `${environmentId}\0${projectId}`;

/**
 * The open thread each checkout is lent to. A thread that runs in the project folder itself,
 * not a worktree, holds that folder until it is settled or snoozed: agents that drive the
 * checkout (play mode, branch switches) cannot share it. Threads that lists hide (side chats,
 * workflow steps, subagents, copies a handoff left behind) never hold one: nobody could settle them.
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
      thread.handoff?.state === "departed" ||
      !isListedThreadLineage(thread.lineage) ||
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

/** 0 free, 1 held by an idle thread, 2 held by a working one. */
export function checkoutBusyness(
  holders: ReadonlyMap<string, CheckoutHolder>,
  checkout: CheckoutRef,
): 0 | 1 | 2 {
  const holder = checkoutHolderOf(holders, checkout);
  return holder === null ? 0 : holder.working ? 2 : 1;
}

/**
 * Where a new thread for `requested` should start: the least busy checkout of the same repository
 * (free, then held by an idle thread, then by a working one), keeping `requested` on a tie and
 * otherwise taking the first in `candidates` order.
 */
export function pickFreeCheckout<TCheckout extends CheckoutRef>(input: {
  readonly requested: TCheckout;
  readonly candidates: ReadonlyArray<TCheckout>;
  readonly holders: ReadonlyMap<string, CheckoutHolder>;
}): TCheckout {
  let best = input.requested;
  let bestBusyness = checkoutBusyness(input.holders, best);
  for (const candidate of input.candidates) {
    if (bestBusyness === 0) break;
    const busyness = checkoutBusyness(input.holders, candidate);
    if (busyness < bestBusyness) {
      best = candidate;
      bestBusyness = busyness;
    }
  }
  return best;
}

/**
 * The checkout one machine offers out of `checkouts`: the least busy, the first on a tie. With
 * `sameFolder`, for an unsent chat that may move there, checkouts at `project`'s folder of the
 * repository come before the others.
 */
export function selectMachineCheckout<TProject extends EnvironmentProject>(
  project: EnvironmentProject,
  checkouts: ReadonlyArray<TProject>,
  holders: ReadonlyMap<string, CheckoutHolder>,
  options: { readonly sameFolder: boolean },
): TProject | undefined {
  const leastBusyFirst = [...checkouts].sort(
    (a, b) => checkoutBusyness(holders, a) - checkoutBusyness(holders, b),
  );
  return (
    (options.sameFolder ? findSameRepositoryFolderProject(project, leastBusyFirst) : undefined) ??
    leastBusyFirst[0]
  );
}
