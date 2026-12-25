import { EnvironmentId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type GitActionProgressEvent,
  type GitActionProgressPhase,
  type GitRunStackedActionResult,
  GitStackedAction,
} from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { runAtomCommand, type AtomCommand, type AtomCommandResult } from "./runtime.ts";
import {
  createVcsActionTransportId,
  type ResolvedVcsActionTarget,
  type RunVcsStackedActionInput,
  VcsActionRemoteFailureError,
  type VcsActionState,
  type VcsActionTarget,
} from "./vcsAction.ts";

/** Bounded, sanitized hook output. `droppedLines` counts older lines evicted to stay in bounds. */
export interface VcsHookTranscript {
  readonly lines: ReadonlyArray<string>;
  readonly chars: number;
  readonly droppedLines: number;
}

/** Context needed to retry a commit a hook rejected, against the target it originally ran on. */
export interface VcsHookFailure {
  readonly target: ResolvedVcsActionTarget;
  readonly actionId: string;
  readonly action: GitStackedAction;
  readonly hookName: string;
  readonly exitCode: number;
  readonly transcript: VcsHookTranscript;
  /** True when `git commit --no-verify` skips the failing hook (pre-commit and commit-msg). */
  readonly canSkipVerification: boolean;
  readonly commitMessage: string | null;
  readonly threadId: ThreadId | null;
  readonly projectId: ProjectId | null;
  readonly pendingRetry: { readonly actionId: string; readonly noVerify: boolean } | null;
}

export interface RetryVcsHookFailureInput {
  readonly actionId: string;
  /** Skips pre-commit and commit-msg for this attempt only. */
  readonly noVerify: boolean;
}

/** A commit hook exited non-zero and git refused the commit. Carries no hook output. */
export class VcsActionHookRejectedError extends Schema.TaggedError<VcsActionHookRejectedError>()(
  "VcsActionHookRejectedError",
  {
    actionId: Schema.String,
    transportActionId: Schema.String,
    action: GitStackedAction,
    environmentId: EnvironmentId,
    cwd: Schema.String,
    hookName: Schema.String,
    exitCode: Schema.Int,
  },
) {
  override get message(): string {
    return `The ${this.hookName} hook rejected the commit (exit code ${this.exitCode}).`;
  }
}

const isRemoteFailure = Schema.is(VcsActionRemoteFailureError);

/** Schema-aware guard for surfaces that report hook rejections through the hook failure UI. */
export const isVcsActionHookRejectedError = Schema.is(VcsActionHookRejectedError);

export const EMPTY_VCS_HOOK_TRANSCRIPT = Object.freeze<VcsHookTranscript>({
  lines: [],
  chars: 0,
  droppedLines: 0,
});

export const VCS_HOOK_TRANSCRIPT_MAX_LINES = 200;
export const VCS_HOOK_TRANSCRIPT_MAX_CHARS = 32 * 1024;
const COMMIT_GATING_HOOKS = new Set(["pre-commit", "prepare-commit-msg", "commit-msg"]);
const NO_VERIFY_HOOKS = new Set(["pre-commit", "commit-msg"]);
// CSI and OSC escape sequences, then any remaining C0/C1 controls except tab.
const TERMINAL_CONTROL_PATTERN =
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-_]?|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Appends one output line, evicting the oldest lines past the line and character bounds. */
export function appendVcsHookTranscript(
  transcript: VcsHookTranscript,
  text: string,
): VcsHookTranscript {
  const line = text
    .replace(TERMINAL_CONTROL_PATTERN, "")
    .trimEnd()
    .slice(0, VCS_HOOK_TRANSCRIPT_MAX_CHARS);
  if (line.length === 0) {
    return transcript;
  }
  const lines = [...transcript.lines, line];
  let chars = transcript.chars + line.length;
  let dropped = 0;
  while (
    lines.length - dropped > VCS_HOOK_TRANSCRIPT_MAX_LINES ||
    chars > VCS_HOOK_TRANSCRIPT_MAX_CHARS
  ) {
    chars -= lines[dropped]!.length;
    dropped += 1;
  }
  return {
    lines: dropped === 0 ? lines : lines.slice(dropped),
    chars,
    droppedLines: transcript.droppedLines + dropped,
  };
}

type RunStackedActionCommand = AtomCommand<
  RunVcsStackedActionInput,
  GitRunStackedActionResult,
  unknown
>;

/**
 * Adds commit hook failures to a VCS action manager, read from the progress it forwards. It
 * forwards progress only while the action owns the target's state, so a rejection after
 * another operation took that state over is reported as the plain failure.
 */
export function withVcsHookFailures<
  M extends {
    readonly stateAtom: (target: VcsActionTarget) => Atom.Writable<VcsActionState>;
    readonly runStackedAction: (target: VcsActionTarget) => RunStackedActionCommand;
  },
>(manager: M) {
  // One rejected commit is surfaced at a time; it keeps its own target so switching projects or
  // environments never retargets the retry.
  const hookFailureAtom = Atom.make<VcsHookFailure | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel("vcs-action:hook-failure"),
  );
  const commands = new Map<string, RunStackedActionCommand>();

  const runStackedAction = (requested: VcsActionTarget): RunStackedActionCommand => {
    const key = JSON.stringify([requested.environmentId, requested.cwd]);
    const existing = commands.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const inner = manager.runStackedAction(requested);
    const target: ResolvedVcsActionTarget | null =
      requested.environmentId === null || requested.cwd === null
        ? null
        : { environmentId: requested.environmentId, cwd: requested.cwd };
    const command: RunStackedActionCommand = {
      ...inner,
      run: (registry, input) =>
        Effect.suspend(() => {
          let transcript = EMPTY_VCS_HOOK_TRANSCRIPT;
          let commitMessage: string | null = null;
          let rejectingHook: { readonly hookName: string; readonly exitCode: number } | null = null;
          let failed: {
            readonly phase: GitActionProgressPhase | null;
            readonly messageLength: number;
          } | null = null;
          let started = false;
          const ownsHookFailure = () =>
            registry.get(hookFailureAtom)?.pendingRetry?.actionId === input.actionId;
          // A new action on the same target replaces the failure it would otherwise leave up.
          const start = () => {
            if (started) return;
            started = true;
            const prior = registry.get(hookFailureAtom);
            if (
              prior !== null &&
              !ownsHookFailure() &&
              prior.target.environmentId === requested.environmentId &&
              prior.target.cwd === requested.cwd
            ) {
              registry.set(hookFailureAtom, null);
            }
          };
          const onProgress = (event: GitActionProgressEvent) => {
            start();
            switch (event.kind) {
              case "phase_started":
                transcript = EMPTY_VCS_HOOK_TRANSCRIPT;
                rejectingHook = null;
                if (event.commitMessage !== undefined) commitMessage = event.commitMessage;
                break;
              case "hook_output":
                transcript = appendVcsHookTranscript(transcript, event.text);
                break;
              case "hook_finished":
                if (
                  event.exitCode !== null &&
                  event.exitCode !== 0 &&
                  COMMIT_GATING_HOOKS.has(event.hookName)
                ) {
                  rejectingHook = { hookName: event.hookName, exitCode: event.exitCode };
                }
                break;
              case "action_failed":
                failed = { phase: event.phase, messageLength: event.message.length };
                break;
            }
            input.onProgress?.(event);
          };

          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the manager's command fails with unknown
          return inner.run(registry, { ...input, onProgress }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                start();
                if (ownsHookFailure()) registry.set(hookFailureAtom, null);
              }),
            ),
            Effect.catch((error) =>
              Effect.suspend(() => {
                start();
                const replaceStateError = (message: string) => {
                  const stateAtom = manager.stateAtom(requested);
                  const state = registry.get(stateAtom);
                  if (state.actionId === input.actionId && state.error !== null) {
                    registry.set(stateAtom, { ...state, error: message });
                  }
                };
                if (target === null || failed === null) {
                  if (ownsHookFailure()) registry.set(hookFailureAtom, null);
                  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- rethrows the manager's error
                  return Effect.fail(error);
                }
                if (failed.phase !== "commit" || rejectingHook === null) {
                  if (ownsHookFailure()) registry.set(hookFailureAtom, null);
                  if (isRemoteFailure(error)) return Effect.fail(error);
                  // The RPC stream fails with the Git error after its failure event, which
                  // carries the phase that callers report.
                  const remote = new VcsActionRemoteFailureError({
                    actionId: input.actionId,
                    transportActionId: createVcsActionTransportId(target, input.actionId),
                    action: input.action,
                    environmentId: target.environmentId,
                    cwd: target.cwd,
                    phase: failed.phase,
                    remoteMessageLength: failed.messageLength,
                  });
                  replaceStateError(remote.message);
                  return Effect.fail(remote);
                }
                const rejected = new VcsActionHookRejectedError({
                  actionId: input.actionId,
                  transportActionId: createVcsActionTransportId(target, input.actionId),
                  action: input.action,
                  environmentId: target.environmentId,
                  cwd: target.cwd,
                  hookName: rejectingHook.hookName,
                  exitCode: rejectingHook.exitCode,
                });
                registry.set(hookFailureAtom, {
                  target,
                  actionId: input.actionId,
                  action: input.action,
                  hookName: rejected.hookName,
                  exitCode: rejected.exitCode,
                  transcript,
                  canSkipVerification: NO_VERIFY_HOOKS.has(rejected.hookName),
                  commitMessage: commitMessage ?? input.commitMessage ?? null,
                  threadId: input.threadId ?? null,
                  projectId: input.projectId ?? null,
                  pendingRetry: null,
                });
                replaceStateError(rejected.message);
                return Effect.fail(rejected);
              }),
            ),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                const failure = registry.get(hookFailureAtom);
                if (failure !== null && ownsHookFailure()) {
                  registry.set(hookFailureAtom, { ...failure, pendingRetry: null });
                }
              }),
            ),
          );
        }),
    };
    commands.set(key, command);
    return command;
  };

  return {
    ...manager,
    runStackedAction,
    /** The latest commit a hook rejected, with its transcript and retry context. */
    hookFailureAtom,
    /**
     * Retries the rejected commit on its original target with the same message. The first attempt
     * already staged its selection and created any feature branch, so the retry commits the index.
     * Resolves to null when there is nothing to retry or a retry is already running.
     */
    retryHookFailure: async (
      registry: AtomRegistry.AtomRegistry,
      input: RetryVcsHookFailureInput,
    ): Promise<AtomCommandResult<GitRunStackedActionResult, unknown> | null> => {
      const failure = registry.get(hookFailureAtom);
      if (failure === null || failure.pendingRetry !== null) {
        return null;
      }
      registry.set(hookFailureAtom, {
        ...failure,
        pendingRetry: { actionId: input.actionId, noVerify: input.noVerify },
      });
      return runAtomCommand(registry, runStackedAction(failure.target), {
        actionId: input.actionId,
        action: failure.action,
        stagedOnly: true,
        ...(failure.commitMessage ? { commitMessage: failure.commitMessage } : {}),
        ...(input.noVerify ? { noVerify: true } : {}),
        ...(failure.threadId !== null ? { threadId: failure.threadId } : {}),
        ...(failure.projectId !== null ? { projectId: failure.projectId } : {}),
      });
    },
    /** Closes the hook failure unless a retry of it is still running. */
    dismissHookFailure: (registry: AtomRegistry.AtomRegistry): void => {
      if (registry.get(hookFailureAtom)?.pendingRetry === null) {
        registry.set(hookFailureAtom, null);
      }
    },
  };
}
