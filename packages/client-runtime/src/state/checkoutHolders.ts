import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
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

type SlotProject = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "archivedAt"
>;

/** "MBP 2" before "MBP 10". */
const compareCheckoutLabels = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true });

const checkoutKey = (environmentId: string, projectId: string) => `${environmentId}\0${projectId}`;

/** How `checkoutOrder` in the client settings names a checkout. */
export const checkoutOrderKey = (checkout: CheckoutRef) =>
  `${checkout.environmentId}:${checkout.id}`;

/**
 * Checkouts of a repository that one machine has several of. Whoever keeps those works in the
 * folders themselves, one thread each, so they are slots rather than bases for worktrees.
 */
function resolveSlotKeys(projects: ReadonlyArray<SlotProject>): ReadonlySet<string> {
  const byRepository = new Map<string, { roots: Set<string>; keys: string[] }>();
  for (const project of projects) {
    if (project.archivedAt != null || !project.repositoryIdentity) continue;
    const repository = checkoutKey(
      project.environmentId,
      repositoryGroupingKeyOf(project.repositoryIdentity),
    );
    const entry = byRepository.get(repository) ?? { roots: new Set<string>(), keys: [] };
    entry.roots.add(project.repositoryIdentity.rootPath ?? project.workspaceRoot);
    entry.keys.push(checkoutKey(project.environmentId, project.id));
    byRepository.set(repository, entry);
  }
  return new Set(
    [...byRepository.values()].flatMap((entry) => (entry.roots.size > 1 ? entry.keys : [])),
  );
}

export function isCheckoutSlot(
  projects: ReadonlyArray<SlotProject>,
  checkout: CheckoutRef,
): boolean {
  return resolveSlotKeys(projects).has(checkoutKey(checkout.environmentId, checkout.id));
}

/**
 * The open thread each checkout is lent to until it is settled or snoozed. Worktree threads hold
 * only slots, where agents work in the folder even with a worktree attached. Threads that lists
 * hide (side chats, subagents, handed-off copies) never hold one: nobody could settle them.
 */
export function resolveCheckoutHolders(
  threads: ReadonlyArray<HolderThread>,
  projects: ReadonlyArray<SlotProject>,
  now: string,
): ReadonlyMap<string, CheckoutHolder> {
  const slots = resolveSlotKeys(projects);
  const holders = new Map<string, CheckoutHolder & { readonly updatedAt: string }>();
  for (const thread of threads) {
    const key = checkoutKey(thread.environmentId, thread.projectId);
    if (
      (thread.worktreePath !== null && !slots.has(key)) ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.settledOverride === "settled" ||
      thread.handoff?.state === "departed" ||
      !isListedThreadLineage(thread.lineage) ||
      effectiveSnoozed(thread, { now })
    ) {
      continue;
    }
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
export function makeCheckoutHoldersAtom(
  threads: Atom.Atom<ReadonlyArray<HolderThread>>,
  projects: Atom.Atom<ReadonlyArray<SlotProject>>,
) {
  return Atom.make((get) =>
    // oxlint-disable-next-line effecttsgo/global-date -- Snooze checks compare wall-clock ISO times.
    resolveCheckoutHolders(get(threads), get(projects), new Date().toISOString()),
  );
}

export function checkoutHolderOf(
  holders: ReadonlyMap<string, CheckoutHolder>,
  checkout: CheckoutRef,
): CheckoutHolder | null {
  return holders.get(checkoutKey(checkout.environmentId, checkout.id)) ?? null;
}

/**
 * How many slots a new thread can take on its own, and how many of those no open thread holds. A
 * checkout grouped on its own is only ever picked by hand, so it does not count.
 */
export function countFreeSlots<TProject extends SlotProject>(
  projects: ReadonlyArray<TProject>,
  holders: ReadonlyMap<string, CheckoutHolder>,
  options: {
    readonly connected: ReadonlySet<string>;
    readonly groupKey: (project: TProject) => string;
  },
): { readonly free: number; readonly total: number } {
  const slots = resolveSlotKeys(projects);
  const groups = Map.groupBy(
    projects.filter((project) => slots.has(checkoutKey(project.environmentId, project.id))),
    options.groupKey,
  );
  const counted = [...groups.values()]
    .filter((group) => group.length > 1)
    .flat()
    .filter((project) => options.connected.has(project.environmentId));
  return {
    free: counted.filter((project) => checkoutHolderOf(holders, project) === null).length,
    total: counted.length,
  };
}

/**
 * Names for a repository's checkouts without the parts every title shares: "PC 1 - Project" and
 * "Mac - Project" read as "PC 1" and "Mac".
 */
export function shortCheckoutLabels(titles: ReadonlyArray<string>): ReadonlyArray<string> {
  const split = titles.map((title) => title.split(/\s+[-–·|]\s+/));
  return split.map(
    (parts, index) =>
      parts.filter((part) => !split.every((other) => other.includes(part))).join(" ") ||
      titles[index]!,
  );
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
 * The order a repository's checkouts are offered in: as the user arranged them, then other
 * machines before `primaryEnvironmentId` when they are slots, so this machine stays free the
 * longest, and after it when they are not.
 */
export function orderCheckouts<TCheckout extends CheckoutRef & { readonly title: string }>(
  checkouts: ReadonlyArray<TCheckout>,
  options: {
    readonly slots: boolean;
    readonly order: ReadonlyArray<string>;
    readonly primaryEnvironmentId: string | null;
    readonly environmentLabel: (environmentId: TCheckout["environmentId"]) => string;
  },
): ReadonlyArray<TCheckout> {
  const rank = (checkout: TCheckout) => {
    const index = options.order.indexOf(checkoutOrderKey(checkout));
    return index === -1 ? options.order.length : index;
  };
  // A machine's checkouts stay together, also one added since the user arranged them.
  const machineRanks = new Map<string, number>();
  for (const checkout of checkouts) {
    const known = machineRanks.get(checkout.environmentId) ?? options.order.length;
    machineRanks.set(checkout.environmentId, Math.min(known, rank(checkout)));
  }
  const machineRank = (checkout: TCheckout) => machineRanks.get(checkout.environmentId)!;
  const later = (checkout: TCheckout) =>
    Number((checkout.environmentId === options.primaryEnvironmentId) === options.slots);
  return [...checkouts].sort(
    (a, b) =>
      machineRank(a) - machineRank(b) ||
      later(a) - later(b) ||
      options
        .environmentLabel(a.environmentId)
        .localeCompare(options.environmentLabel(b.environmentId)) ||
      a.environmentId.localeCompare(b.environmentId) ||
      rank(a) - rank(b) ||
      compareCheckoutLabels(a.title, b.title),
  );
}

/**
 * `machines` lists each machine's checkout keys as shown. Moves `key` one place up its machine, or
 * the whole machine up when `key` is already its first, and returns the flat order to store.
 */
export function moveCheckoutUp(
  machines: ReadonlyArray<ReadonlyArray<string>>,
  key: string,
): ReadonlyArray<string> {
  const next = machines.map((keys) => [...keys]);
  const machine = next.findIndex((keys) => keys.includes(key));
  if (machine === -1) return next.flat();
  const keys = next[machine]!;
  const index = keys.indexOf(key);
  if (index > 0) {
    keys.splice(index - 1, 0, ...keys.splice(index, 1));
  } else if (machine > 0) {
    next.splice(machine - 1, 0, ...next.splice(machine, 1));
  }
  return next.flat();
}

/**
 * Where a new thread for `requested` should start: the least busy checkout of the same repository
 * (free, then held by an idle thread, then by a working one), the first in `candidates` order on
 * a tie. Outside slots, a tie keeps `requested`.
 */
export function pickFreeCheckout<TCheckout extends CheckoutRef>(input: {
  readonly slots: boolean;
  readonly requested: TCheckout;
  readonly candidates: ReadonlyArray<TCheckout>;
  readonly holders: ReadonlyMap<string, CheckoutHolder>;
}): TCheckout {
  let best = (input.slots ? input.candidates[0] : undefined) ?? input.requested;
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
