import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  checkoutHolderOf,
  pickFreeCheckout,
  resolveCheckoutHolders,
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

describe("resolveCheckoutHolders", () => {
  it("lends a checkout to an open thread until it is settled or snoozed", () => {
    const holders = resolveCheckoutHolders(
      [
        thread("open", one),
        thread("settled", two, { settledOverride: "settled" }),
        thread("snoozed", miniCheckout, { snoozedUntil: "2026-06-11T00:00:00.000Z" }),
      ],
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
      NOW,
    );
    expect(checkoutHolderOf(holders, one)).toBeNull();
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
      NOW,
    );
    expect(checkoutHolderOf(holders, one)).toMatchObject({ title: "working", working: true });
  });
});

describe("pickFreeCheckout", () => {
  it("keeps a free request and otherwise takes the first free candidate", () => {
    const holders = resolveCheckoutHolders([thread("a", one)], NOW);
    const candidates = [one, two, miniCheckout];
    expect(pickFreeCheckout({ requested: two, candidates, holders })).toBe(two);
    expect(pickFreeCheckout({ requested: one, candidates, holders })).toBe(two);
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
      NOW,
    );
    const candidates = [one, two, miniCheckout];
    expect(pickFreeCheckout({ requested: one, candidates, holders })).toBe(two);
    expect(pickFreeCheckout({ requested: miniCheckout, candidates, holders })).toBe(miniCheckout);
  });
});

describe("selectMachineCheckout", () => {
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
  const macRoot = project(mac, "/work/demo", "");
  const app = project(mini, "/srv/demo", "/apps/web");
  const root = project(mini, "/srv/demo", "");
  const secondRoot = project(mini, "/srv/demo-2", "");

  it("moves an unsent chat to the least busy checkout of its own folder", () => {
    const holders = resolveCheckoutHolders([thread("a", root)], NOW);
    const pick = (checkouts: EnvironmentProject[], sameFolder = true) =>
      selectMachineCheckout(macRoot, checkouts, holders, { sameFolder });
    expect(pick([app, root, secondRoot])).toBe(secondRoot);
    // A free checkout of another folder does not take the chat out of its own.
    expect(pick([app, root])).toBe(root);
    expect(pick([app])).toBe(app);
    expect(pick([app, root], false)).toBe(app);
  });
});
