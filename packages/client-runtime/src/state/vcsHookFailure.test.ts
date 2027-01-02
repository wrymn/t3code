// oxlint-disable t3code/no-mock-soup-in-tests -- fork-only test predating the rule; kept out of the upstream allowlist to avoid merge conflicts.
import { vi } from "vite-plus/test";
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  GitCommandError,
  type GitActionProgressEvent,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
} from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
import { runAtomCommand } from "./runtime.ts";
import {
  createVcsActionManager,
  createVcsActionTransportId,
  VcsActionRemoteFailureError,
} from "./vcsAction.ts";
import {
  appendVcsHookTranscript,
  EMPTY_VCS_HOOK_TRANSCRIPT,
  VCS_HOOK_TRANSCRIPT_MAX_CHARS,
  VCS_HOOK_TRANSCRIPT_MAX_LINES,
  VcsActionHookRejectedError,
  withVcsHookFailures,
} from "./vcsHookFailure.ts";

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
      scopes: [AuthOrchestrationReadScope, AuthSourceControlWriteScope],
    }),
  ),
);

const action = "commit_push" as const;
const cwd = "/repo";
const environmentId = EnvironmentId.make("environment-1");
const targetKey = { environmentId, cwd };
const result: GitRunStackedActionResult = {
  action,
  branch: { status: "skipped_not_requested" },
  commit: { status: "created", commitSha: "abc123", subject: "Test commit" },
  push: { status: "pushed", branch: "feature" },
  pr: { status: "skipped_not_requested" },
  toast: { title: "Changes pushed", cta: { kind: "none" } },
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

function harness(
  respond: (input: GitRunStackedActionInput) => Stream.Stream<GitActionProgressEvent, unknown>,
) {
  return Effect.gen(function* () {
    const connectionState: SupervisorConnectionState = {
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    };
    const rpcInputs = new Array<GitRunStackedActionInput>();
    const client = {
      [WS_METHODS.gitRunStackedAction]: (input: GitRunStackedActionInput) => {
        rpcInputs.push(input);
        return respond(input);
      },
    } as unknown as WsRpcProtocolClient;
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Test environment",
        httpBaseUrl: "https://environment.example.test",
        wsBaseUrl: "wss://environment.example.test",
      }),
      state: yield* SubscriptionRef.make(connectionState),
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
    const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
      _environmentId,
      stream,
    ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const runtime = Atom.runtime(
      Layer.merge(
        Layer.succeed(
          EnvironmentRegistry.EnvironmentRegistry,
          EnvironmentRegistry.EnvironmentRegistry.of({
            run,
            runStream,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        ),
        Layer.succeed(Persistence.EnvironmentCacheStore, emptyCache),
      ),
    );
    const manager = withVcsHookFailures(createVcsActionManager(runtime));
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
      Effect.sync(() => registry.dispose()),
    );
    return { manager, registry, rpcInputs };
  });
}

/** A commit whose `hookName` hook exits 2, failing the action in `phase`, then the RPC error. */
function rejectedCommit(
  input: GitRunStackedActionInput,
  options: {
    readonly hookName: string;
    readonly phase: "commit" | "push";
    readonly text: string;
    readonly rpcFails?: boolean;
  },
) {
  const base = { actionId: input.actionId, cwd, action: input.action };
  return Stream.fromIterable<GitActionProgressEvent>([
    {
      ...base,
      kind: "phase_started",
      phase: "commit",
      label: "Committing...",
      commitMessage: "Resolved subject",
    },
    { ...base, kind: "hook_output", hookName: null, stream: "stdout", text: "checking assets" },
    { ...base, kind: "hook_started", hookName: options.hookName },
    {
      ...base,
      kind: "hook_output",
      hookName: options.hookName,
      stream: "stderr",
      text: options.text,
    },
    { ...base, kind: "hook_finished", hookName: options.hookName, exitCode: 2, durationMs: 3 },
    { ...base, kind: "action_failed", phase: options.phase, message: "hook failed do-not-log" },
  ]).pipe(
    Stream.concat(
      options.rpcFails === false
        ? Stream.empty
        : Stream.fail(
            new GitCommandError({ operation: "commit", command: "git", cwd, detail: "failed" }),
          ),
    ),
  );
}

describe("vcs hook failures", () => {
  it("keeps the newest hook output, without terminal controls, within the bounds", () => {
    expect(
      appendVcsHookTranscript(EMPTY_VCS_HOOK_TRANSCRIPT, "\u001b[31mred\u001b[0m\u0007  ").lines,
    ).toEqual(["red"]);

    let transcript = EMPTY_VCS_HOOK_TRANSCRIPT;
    for (let line = 1; line <= VCS_HOOK_TRANSCRIPT_MAX_LINES + 50; line += 1) {
      transcript = appendVcsHookTranscript(transcript, `line ${line}`);
    }
    expect(transcript.lines).toHaveLength(VCS_HOOK_TRANSCRIPT_MAX_LINES);
    expect(transcript.lines[0]).toBe("line 51");
    expect(transcript.droppedLines).toBe(50);

    const huge = appendVcsHookTranscript(transcript, "x".repeat(VCS_HOOK_TRANSCRIPT_MAX_CHARS * 2));
    expect(huge.lines).toEqual(["x".repeat(VCS_HOOK_TRANSCRIPT_MAX_CHARS)]);
    expect(huge.chars).toBe(VCS_HOOK_TRANSCRIPT_MAX_CHARS);
    expect(huge.droppedLines).toBe(50 + VCS_HOOK_TRANSCRIPT_MAX_LINES);
  });

  it.effect("reports only a commit-gating hook that failed the commit phase", () =>
    Effect.gen(function* () {
      const cases = [
        { hookName: "pre-commit", phase: "commit" },
        { hookName: "post-commit", phase: "commit" },
        { hookName: "pre-commit", phase: "push" },
        { hookName: "commit-msg", phase: "commit", rpcFails: false },
      ] as const;
      let index = 0;
      const { manager, registry } = yield* harness((input) =>
        rejectedCommit(input, { ...cases[index++]!, text: "secret=do-not-log" }),
      );
      const runOnce = (id: string) =>
        Effect.promise(() =>
          runAtomCommand(registry, manager.runStackedAction(targetKey), { actionId: id, action }),
        ).pipe(
          Effect.map((outcome) =>
            AsyncResult.isFailure(outcome) ? Cause.squash(outcome.cause) : null,
          ),
        );

      const rejected = yield* runOnce("gating");
      expect(rejected).toBeInstanceOf(VcsActionHookRejectedError);
      expect(rejected).toMatchObject({ hookName: "pre-commit", exitCode: 2, environmentId, cwd });
      expect(JSON.stringify(rejected)).not.toContain("do-not-log");
      expect(registry.get(manager.stateAtom(targetKey)).error).toBe(
        "The pre-commit hook rejected the commit (exit code 2).",
      );
      expect(registry.get(manager.hookFailureAtom)?.transcript.lines).toEqual([
        "checking assets",
        "secret=do-not-log",
      ]);

      expect(yield* runOnce("post-commit")).toMatchObject({
        _tag: "VcsActionRemoteFailureError",
        phase: "commit",
      });
      expect(registry.get(manager.hookFailureAtom)).toBeNull();
      const push = yield* runOnce("push-phase");
      expect(push).toBeInstanceOf(VcsActionRemoteFailureError);
      expect(push).toMatchObject({ phase: "push" });
      expect(registry.get(manager.stateAtom(targetKey)).error).toBe(
        "Source control action 'commit_push' failed during push.",
      );
      expect(registry.get(manager.hookFailureAtom)).toBeNull();

      // A stream that ends cleanly after the failure event still reports the hook.
      expect(yield* runOnce("clean-end")).toMatchObject({
        _tag: "VcsActionHookRejectedError",
        hookName: "commit-msg",
      });
      expect(registry.get(manager.hookFailureAtom)?.canSkipVerification).toBe(true);
    }),
  );

  it.effect("retains a hook rejection for one-shot retries on its original target", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-hook-retry");
      const outcomes = ["reject", "reject", "succeed", "reject", "succeed", "reject"];
      let attempt = 0;
      const { manager, registry, rpcInputs } = yield* harness((input) => {
        attempt += 1;
        if (outcomes.shift() === "succeed") {
          return Stream.fromIterable<GitActionProgressEvent>([
            {
              actionId: input.actionId,
              cwd,
              action: input.action,
              kind: "action_finished",
              result,
            },
          ]);
        }
        return rejectedCommit(input, {
          hookName: "pre-commit",
          phase: "commit",
          text: `attempt ${attempt}`,
        });
      });
      const runFresh = (id: string) =>
        Effect.promise(() =>
          runAtomCommand(registry, manager.runStackedAction(targetKey), {
            actionId: id,
            action,
            featureBranch: true,
            filePaths: ["src/a.ts"],
            threadId,
          }),
        );
      const retry = (id: string, noVerify: boolean) =>
        Effect.promise(() => manager.retryHookFailure(registry, { actionId: id, noVerify }));

      const rejected = yield* runFresh("hook-first");
      expect(AsyncResult.isFailure(rejected) && Cause.squash(rejected.cause)).toBeInstanceOf(
        VcsActionHookRejectedError,
      );
      expect(registry.get(manager.hookFailureAtom)).toEqual({
        target: targetKey,
        actionId: "hook-first",
        action,
        hookName: "pre-commit",
        exitCode: 2,
        transcript: { lines: ["checking assets", "attempt 1"], chars: 24, droppedLines: 0 },
        canSkipVerification: true,
        commitMessage: "Resolved subject",
        threadId,
        projectId: null,
        pendingRetry: null,
      });

      yield* retry("hook-bypass", true);
      expect(rpcInputs[1]).toEqual({
        actionId: createVcsActionTransportId(targetKey, "hook-bypass"),
        cwd,
        action,
        commitMessage: "Resolved subject",
        stagedOnly: true,
        noVerify: true,
        threadId,
      });
      expect(registry.get(manager.hookFailureAtom)).toMatchObject({
        actionId: "hook-bypass",
        transcript: { lines: ["checking assets", "attempt 2"] },
        pendingRetry: null,
      });

      const retried = yield* retry("hook-retry", false);
      expect(retried !== null && AsyncResult.isSuccess(retried)).toBe(true);
      expect(rpcInputs[2]).not.toHaveProperty("noVerify");
      expect(rpcInputs[2]).toMatchObject({ stagedOnly: true, commitMessage: "Resolved subject" });
      expect(registry.get(manager.hookFailureAtom)).toBeNull();
      expect(yield* retry("nothing-to-retry", false)).toBeNull();

      yield* runFresh("hook-second");
      expect(registry.get(manager.hookFailureAtom)).not.toBeNull();
      yield* runFresh("fresh-success");
      expect(rpcInputs[4]).not.toHaveProperty("noVerify");
      expect(rpcInputs[4]).toMatchObject({ featureBranch: true, filePaths: ["src/a.ts"] });
      expect(registry.get(manager.hookFailureAtom)).toBeNull();

      yield* runFresh("hook-dismissed");
      manager.dismissHookFailure(registry);
      expect(registry.get(manager.hookFailureAtom)).toBeNull();
      expect(rpcInputs).toHaveLength(6);
    }),
  );
});
