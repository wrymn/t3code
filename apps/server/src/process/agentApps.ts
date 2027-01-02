import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type * as ProcessRunner from "../processRunner.ts";
import { isMacApp } from "./agentScope.ts";
import * as MacProcessEnvironment from "./macProcessEnvironment.ts";

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
}

/** Why a session's process ended, as the session manager knows it. */
export interface AgentSessionClosing {
  readonly reason: string;
  readonly threadTitle: Effect.Effect<string | undefined>;
}

/** Each process's arguments after its name. The environment follows them, so it can match too. */
type Arguments = ReadonlyMap<number, ReadonlyArray<string>>;

/** The arguments in a NUL-separated `KERN_PROCARGS2` text. */
function parseArguments(text: string): ReadonlyArray<string> {
  const fields = text.split("\0");
  // NULs pad the executable path up to the process's name.
  let name = 1;
  while (fields[name] === "") name++;
  return fields.slice(name + 1);
}

/** The apps among `rows` that no other app started. A headless browser is a job, not an app. */
export function selectAgentApps<Row extends ProcessRow>(
  rows: ReadonlyArray<Row>,
  executables: ReadonlyMap<number, string>,
  args: Arguments,
  ownExecutable: string,
): ReadonlyArray<Row> {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  // The desktop app runs its own MCP helpers as Node through its app executable.
  const isApp = ({ pid }: ProcessRow) => {
    const executable = executables.get(pid) ?? "";
    return (
      isMacApp(executable) &&
      executable !== ownExecutable &&
      !(args.get(pid) ?? []).some((arg) => /^--headless(=|$)/.test(arg))
    );
  };
  return rows.filter((row) => {
    if (!isApp(row)) return false;
    const seen = new Set<number>();
    for (let parent = byPid.get(row.ppid); parent; parent = byPid.get(parent.ppid)) {
      if (isApp(parent)) return false;
      if (seen.has(parent.pid)) break;
      seen.add(parent.pid);
    }
    return true;
  });
}

/**
 * The apps, everything under them, and their bundles' helpers that launchd adopted, such as Unity's
 * crash handler. A process whose executable could not be read may be an app, so it stays too.
 */
export function selectKeptProcesses(
  rows: ReadonlyArray<ProcessRow>,
  apps: ReadonlyArray<Pick<ProcessRow, "pid">>,
  executables: ReadonlyMap<number, string>,
): ReadonlySet<number> {
  const bundles = apps.map(({ pid }) => (executables.get(pid) ?? "").replace(/MacOS\/[^/]+$/i, ""));
  const kept = new Set(apps.map(({ pid }) => pid));
  for (const { pid } of rows) {
    const executable = executables.get(pid);
    if (executable === undefined || bundles.some((bundle) => executable.startsWith(bundle)))
      kept.add(pid);
  }
  const children = Map.groupBy(rows, (row) => row.ppid);
  for (const parent of kept) for (const child of children.get(parent) ?? []) kept.add(child.pid);
  return kept;
}

/** Finds the apps a macOS agent left running, and reports in their logs that T3 closed them. */
export const make = Effect.fnUntraced(function* (
  processRunner: ProcessRunner.ProcessRunner["Service"],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ownExecutable = yield* HostProcess.ExecutablePath;

  const readExecutables = (rows: ReadonlyArray<ProcessRow>) =>
    rows.length === 0
      ? Effect.succeed(new Map<number, string>())
      : processRunner
          .run({
            command: "ps",
            args: ["-ww", "-o", "pid=,comm=", "-p", rows.map((row) => row.pid).join(",")],
            timeout: "5 seconds",
          })
          .pipe(
            Effect.map(({ stdout }) => {
              const executables = new Map<number, string>();
              for (const line of stdout.split("\n")) {
                const match = /^\s*(\d+)\s+(.+)$/.exec(line.trimEnd());
                if (match) executables.set(Number(match[1]), match[2]!);
              }
              return executables;
            }),
            Effect.orElseSucceed(() => new Map<number, string>()),
          );

  /** The file a Unity Editor writes its log to, which is its standard error. */
  const editorLog = (pid: number, executable: string) =>
    path.basename(executable) !== "Unity"
      ? Effect.undefined
      : processRunner
          .run({
            command: "/usr/sbin/lsof",
            args: ["-w", "-n", "-P", "-a", "-p", String(pid), "-d", "2", "-Ftn"],
            timeout: "2 seconds",
          })
          .pipe(
            Effect.map(({ stdout }) => /^tREG\nn(\/.+)$/m.exec(stdout)?.[1]),
            Effect.orElseSucceed(() => undefined),
          );

  /** Call while the processes still run: an exited one has no executable or log to read. */
  const find = Effect.fnUntraced(function* <Row extends ProcessRow>(rows: ReadonlyArray<Row>) {
    const executables = yield* readExecutables(rows);
    const texts = yield* MacProcessEnvironment.readMacProcessArguments(
      [...executables].flatMap(([pid, executable]) => (isMacApp(executable) ? [pid] : [])),
    );
    const args: Arguments = new Map([...texts].map(([pid, text]) => [pid, parseArguments(text)]));
    const apps = yield* Effect.forEach(
      selectAgentApps(rows, executables, args, ownExecutable),
      ({ pid }) => {
        const executable = executables.get(pid) ?? "";
        return Effect.map(editorLog(pid, executable), (log) => ({ pid, executable, log }));
      },
    );
    return { apps, executables };
  });
  type App = Effect.Success<ReturnType<typeof find>>["apps"][number];

  /** Call once the apps have exited. Never fails, so a log that cannot be written changes nothing. */
  const reportClosed = Effect.fnUntraced(function* (
    apps: ReadonlyArray<App>,
    threadId: string,
    { reason, threadTitle }: AgentSessionClosing,
  ) {
    const title = yield* threadTitle.pipe(
      Effect.timeoutOption("2 seconds"),
      Effect.map(Option.getOrUndefined),
    );
    const thread = title === undefined ? threadId : `"${title}" (${threadId})`;
    const now = DateTime.formatIso(yield* DateTime.now);
    for (const { pid, executable, log } of apps) {
      const line = `\n[T3 Code] ${now} T3 Code closed this Unity Editor (pid ${pid}). Reason: ${reason} Thread: ${thread}.\n`;
      const logged =
        log !== undefined &&
        (yield* fileSystem.writeFileString(log, line, { flag: "a" }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ));
      yield* Effect.logInfo("orchestration-v2.agent-app-closed", {
        threadId,
        pid,
        executable,
        reason,
        ...(logged ? { appLog: log } : {}),
      });
    }
  });

  return { find, reportClosed };
});
