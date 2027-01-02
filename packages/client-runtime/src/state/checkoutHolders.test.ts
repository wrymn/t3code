import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  checkoutHolderOf,
  checkoutOrderKey,
  moveCheckoutUp,
  countFreeSlots,
  orderCheckouts,
  pickFreeCheckout,
  resolveCheckoutHolders,
  shortCheckoutLabels,
  selectMachineCheckout,
} from "./checkoutHolders.ts";
import type { EnvironmentProject } from "./models.ts";

const NOW = "2026-06-10T12:00:00.000Z";
const mac = EnvironmentId.make("mac");
const mini = EnvironmentId.make("mini");
const one = { environmentId: mac, id: ProjectId.make("one") };
const two = { environmentId: mac, id: ProjectId.make("two") };
const miniCheckout = { environmentId: mini, id: ProjectId.make("mini") };

function thread(
  id: string,
  checkout: { environmentId: EnvironmentId; id: ProjectId },
  overrides: Partial<Parameters<typeof resolveCheckoutHolders>[0][number]> = {},
): Parameters<typeof resolveCheckoutHolders>[0][number] {
  return {
    id: ThreadId.make(id),
    environmentId: checkout.environmentId,
    projectId: checkout.id,
    title: id,
    worktreePath: null,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    updatedAt: "2026-06-10T11:00:00.000Z",
    handoff: null,
    latestRun: null,
    runtime: null,
    snoozedUntil: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default",
    ...overrides,
  };
}

const project = (
  environmentId: EnvironmentId,
  rootPath: string,
  folder: string,
): EnvironmentProject => ({
  environmentId,
  id: ProjectId.make(`${rootPath}${folder}`),
  title: `${rootPath}${folder}`,
  workspaceRoot: `${rootPath}${folder}`,
  repositoryIdentity: {
    canonicalKey: "github.com/acme/demo",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/demo.git",
    },
    rootPath,
  },
  defaultModelSelection: null,
  scripts: [],
  createdAt: NOW,
  updatedAt: NOW,
});

describe("resolveCheckoutHolders", () => {
  it("lends a checkout to an open thread until it is settled or snoozed", () => {
    const holders = resolveCheckoutHolders(
      [
        thread("open", one),
        thread("settled", two, { settledOverride: "settled" }),
        thread("snoozed", miniCheckout, { snoozedUntil: "2026-06-11T00:00:00.000Z" }),
      ],
      [],
      NOW,
    );
    expect(checkoutHolderOf(holders, one)?.title).toBe("open");
    expect(checkoutHolderOf(holders, two)).toBeNull();
    expect(checkoutHolderOf(holders, miniCheckout)).toBeNull();
  });

  it("leaves worktree threads and threads lists hide out", () => {
    const holders = resolveCheckoutHolders(
      [
        thread("worktree", one, { worktreePath: "/tmp/wt" }),
        thread("child", one, {
          lineage: {
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
            rootThreadId: ThreadId.make("parent"),
          },
        }),
        thread("side chat", one, {
          lineage: {
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "fork",
            rootThreadId: ThreadId.make("parent"),
            sideChat: true,
          },
        }),
        thread("handed off", one, {
          handoff: {
            state: "departed",
            handoffId: "handoff",
            environmentId: mini,
            label: "Mac mini",
            threadId: ThreadId.make("continued"),
          },
        }),
      ],
      [],
      NOW,
    );
    expect(checkoutHolderOf(holders, one)).toBeNull();
  });

  it("counts a worktree thread where the machine has several checkouts of the repository", () => {
    const slot = project(mac, "/work/demo", "");
    const single = project(mini, "/srv/demo", "");
    const projects = [
      slot,
      project(mac, "/work/demo-2", ""),
      single,
      project(mini, "/srv/demo", "/apps/web"),
    ];
    const holders = resolveCheckoutHolders(
      [
        thread("in slot", slot, { worktreePath: "/tmp/wt" }),
        thread("in worktree", single, { worktreePath: "/tmp/wt" }),
      ],
      projects,
      NOW,
    );
    expect(checkoutHolderOf(holders, slot)?.title).toBe("in slot");
    expect(checkoutHolderOf(holders, single)).toBeNull();
  });

  it("names the working thread over a newer idle one", () => {
    const holders = resolveCheckoutHolders(
      [
        thread("working", one, {
          runtime: {
            status: "running",
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: NOW,
          },
        }),
        thread("idle", one, { updatedAt: NOW }),
      ],
      [],
      NOW,
    );
    expect(checkoutHolderOf(holders, one)).toMatchObject({ title: "working", working: true });
  });
});

describe("pickFreeCheckout", () => {
  it("keeps a free request and otherwise takes the first free candidate", () => {
    const holders = resolveCheckoutHolders([thread("a", one)], [], NOW);
    const candidates = [one, two, miniCheckout];
    expect(pickFreeCheckout({ slots: false, requested: two, candidates, holders })).toBe(two);
    expect(pickFreeCheckout({ slots: false, requested: one, candidates, holders })).toBe(two);
  });

  it("takes slots in order even when the requested one is free", () => {
    const holders = resolveCheckoutHolders([thread("a", one)], [], NOW);
    const candidates = [one, miniCheckout, two];
    expect(pickFreeCheckout({ slots: true, requested: two, candidates, holders })).toBe(
      miniCheckout,
    );
  });

  it("prefers a checkout an idle thread holds when every checkout is held", () => {
    const running = {
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: NOW,
      },
    };
    const holders = resolveCheckoutHolders(
      [thread("a", one, running), thread("b", two), thread("c", miniCheckout)],
      [],
      NOW,
    );
    const candidates = [one, two, miniCheckout];
    expect(pickFreeCheckout({ slots: false, requested: one, candidates, holders })).toBe(two);
    expect(pickFreeCheckout({ slots: false, requested: miniCheckout, candidates, holders })).toBe(
      miniCheckout,
    );
  });
});

describe("selectMachineCheckout", () => {
  const macRoot = project(mac, "/work/demo", "");
  const app = project(mini, "/srv/demo", "/apps/web");
  const root = project(mini, "/srv/demo", "");
  const secondRoot = project(mini, "/srv/demo-2", "");

  it("moves an unsent chat to the least busy checkout of its own folder", () => {
    const holders = resolveCheckoutHolders([thread("a", root)], [], NOW);
    const pick = (checkouts: EnvironmentProject[], sameFolder = true) =>
      selectMachineCheckout(macRoot, checkouts, holders, { sameFolder });
    expect(pick([app, root, secondRoot])).toBe(secondRoot);
    // A free checkout of another folder does not take the chat out of its own.
    expect(pick([app, root])).toBe(root);
    expect(pick([app])).toBe(app);
    expect(pick([app, root], false)).toBe(app);
  });
});

describe("checkout order", () => {
  const mac2 = project(mac, "/work/demo-2", "");
  const mac3 = project(mac, "/work/demo-3", "");
  const mini1 = project(mini, "/srv/demo-1", "");
  const mini2 = project(mini, "/srv/demo-2", "");
  const list = (order: ReadonlyArray<string>, slots = true) =>
    orderCheckouts([mac2, mac3, mini2, mini1], {
      slots,
      order,
      primaryEnvironmentId: mac,
      environmentLabel: (environmentId) => environmentId,
    });

  it("offers this machine's slots last until the user moves them", () => {
    expect(list([])).toEqual([mini1, mini2, mac2, mac3]);
    expect(list([], false)).toEqual([mac2, mac3, mini1, mini2]);
    const machines = [[mini1, mini2].map(checkoutOrderKey), [mac2, mac3].map(checkoutOrderKey)];
    expect(list(moveCheckoutUp(machines, checkoutOrderKey(mac3)))).toEqual([
      mini1,
      mini2,
      mac3,
      mac2,
    ]);
    expect(list(moveCheckoutUp(machines, checkoutOrderKey(mac2)))).toEqual([
      mac2,
      mac3,
      mini1,
      mini2,
    ]);
    // A slot added later joins its machine instead of going last.
    expect(list([mini1, mac2, mac3].map(checkoutOrderKey))).toEqual([mini1, mini2, mac2, mac3]);
  });
});

describe("free slots", () => {
  const mac1 = project(mac, "/work/demo-1", "");
  const mac2 = project(mac, "/work/demo-2", "");
  const mini1 = project(mini, "/srv/demo-1", "");
  const mini2 = project(mini, "/srv/demo-2", "");

  it("leaves out checkouts grouped on their own and machines that are away", () => {
    const projects = [mac1, mac2, mini1, mini2];
    const options = {
      connected: new Set<string>([mac, mini]),
      groupKey: (entry: EnvironmentProject) => (entry === mac1 ? "alone" : "together"),
    };
    expect(countFreeSlots(projects, new Map(), options)).toEqual({ free: 3, total: 3 });
    expect(
      countFreeSlots(projects, new Map(), { ...options, connected: new Set<string>([mac]) }),
    ).toEqual({ free: 1, total: 1 });
    expect(countFreeSlots([mac1, mini1], new Map(), options)).toEqual({ free: 0, total: 0 });
  });

  it("names checkouts without the parts their titles share", () => {
    expect(shortCheckoutLabels(["PC 1 - Demo", "Demo · Mini 2"])).toEqual(["PC 1", "Mini 2"]);
    expect(shortCheckoutLabels(["Demo", "Demo"])).toEqual(["Demo", "Demo"]);
  });
});
