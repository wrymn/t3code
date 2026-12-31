// oxlint-disable t3code/no-mock-soup-in-tests -- fork-only test predating the rule; kept out of the upstream allowlist to avoid merge conflicts.
import { vi } from "vite-plus/test";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VcsStatusStreamEvent } from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createVcsEnvironmentAtoms } from "./vcs.ts";
import { withVcsStaging } from "./vcsStaging.ts";
import * as VcsStatuses from "./vcsStatuses.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: grantedSessions }),
}));
const grantedSessions = Atom.family((_id: EnvironmentId) =>
  Atom.make(
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthSourceControlWriteScope],
    }),
  ),
);

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const CONNECTED_CONNECTION_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  attempt: 1,
  generation: 1,
};

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client,
    socketOpened: Effect.void,
    initialConfig: Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const emptyCache = Persistence.EnvironmentCacheStore.of({
  loadShell: () => Effect.succeedNone,
  saveShell: () => Effect.void,
  loadThread: () => Effect.succeedNone,
  saveThread: () => Effect.void,
  saveThreadIfNewer: () => Effect.succeed(true),
  removeThread: () => Effect.void,
  loadServerConfig: () => Effect.succeedNone,
  saveServerConfig: () => Effect.void,
  loadVcsRefs: () => Effect.succeedNone,
  saveVcsRefs: () => Effect.void,
  removeVcsRefs: () => Effect.void,
  clearVcsRefs: () => Effect.void,
  clear: () => Effect.void,
});

describe("staging status", () => {
  it.effect("refetches after index writes and when only the index revision changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let reads = 0;
        const statusEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
        const client = {
          [WS_METHODS.vcsGetStagingStatus]: () => Effect.sync(() => ++reads),
          [WS_METHODS.vcsStagePaths]: () => Effect.void,
          [WS_METHODS.vcsDiscardPaths]: () => Effect.void,
          [WS_METHODS.vcsRefreshStatus]: () => Effect.succeed({}),
          [WS_METHODS.subscribeVcsStatus]: () => Stream.fromQueue(statusEvents),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          _environmentId,
          effect,
        ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          _environmentId,
          stream,
        ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.mergeAll(
            VcsStatuses.layer,
            Layer.succeed(Persistence.EnvironmentCacheStore, emptyCache),
          ).pipe(
            Layer.provideMerge(
              Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            ),
          ),
        );
        const atoms = withVcsStaging(runtime, createVcsEnvironmentAtoms(runtime));
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
          Effect.sync(() => registry.dispose()),
        );
        const target = { environmentId: TARGET.environmentId, input: { cwd: "/repo" } };
        const statusAtom = atoms.status(target);
        const indexRevisionSeen = (revision: string) =>
          Effect.callback<void>((resume) => {
            const check = () => {
              const status = Option.getOrNull(AsyncResult.value(registry.get(statusAtom)));
              if (status?.indexRevision === revision) resume(Effect.void);
            };
            check();
            return Effect.sync(registry.subscribe(statusAtom, check));
          });
        const local = (indexRevision: string): VcsStatusStreamEvent => ({
          _tag: "localUpdated",
          local: {
            isRepo: true,
            hasPrimaryRemote: false,
            isDefaultRef: true,
            refName: "main",
            hasWorkingTreeChanges: true,
            workingTree: { files: [], insertions: 1, deletions: 0 },
            indexRevision,
          },
        });

        yield* Queue.offer(statusEvents, local("index-1"));
        yield* indexRevisionSeen("index-1");
        const stagingAtom = atoms.stagingStatus(target);
        registry.mount(stagingAtom);
        const read = AtomRegistry.getResult(registry, stagingAtom, {
          suspendOnWaiting: true,
        }).pipe(Effect.tap(() => Effect.yieldNow));
        expect(yield* read).toBe(1);

        yield* atoms.stagePaths.run(registry, { ...target, input: { cwd: "/repo", paths: ["a"] } });
        expect(yield* read).toBe(2);
        yield* atoms.discardPaths.run(registry, {
          ...target,
          input: { cwd: "/repo", paths: ["a"] },
        });
        expect(yield* read).toBe(3);
        yield* atoms.refreshStatus.run(registry, target);
        expect(yield* read).toBe(4);

        // `git add` outside T3 Code changes the index but not the working-tree totals.
        yield* Queue.offer(statusEvents, local("index-2"));
        yield* indexRevisionSeen("index-2");
        expect(yield* read).toBe(5);
      }),
    ),
  );
});
