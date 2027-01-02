import { assert, it } from "@effect/vitest";

import { selectAgentApps, selectKeptProcesses } from "./agentApps.ts";

const row = (pid: number, ppid: number) => ({ pid, ppid });
const unity = "/Applications/Unity/Hub/Editor/6000/Unity.app/Contents";
const own = "/Applications/T3 Code.app/Contents/MacOS/T3 Code";

it("keeps an app with its workers and adopted helpers, and no job", () => {
  const rows = [
    row(100, 1),
    row(101, 100),
    row(102, 101),
    row(103, 1),
    row(200, 1),
    row(201, 200),
    row(300, 1),
    row(400, 1),
    row(500, 1),
    row(600, 1),
  ];
  const executables = new Map([
    [100, `${unity}/MacOS/Unity`],
    [101, `${unity}/MacOS/Unity`],
    [102, `${unity}/Helpers/UnityShaderCompiler`],
    [103, `${unity}/Helpers/UnityMacCrashHandler`],
    [200, "/bin/zsh"],
    [201, "/usr/local/bin/node"],
    [300, "/opt/Python.framework/Versions/3.14/Resources/Python.app/Contents/MacOS/Python"],
    [400, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
    [500, own],
  ]);
  const args = new Map([[400, ["--headless=new", "about:blank"]]]);

  const apps = selectAgentApps(rows, executables, args, own);
  assert.deepStrictEqual(
    apps.map(({ pid }) => pid),
    [100],
  );
  // 600 has no readable executable, so it may be an app.
  assert.deepStrictEqual(
    [...selectKeptProcesses(rows, apps, executables)].sort(),
    [100, 101, 102, 103, 600],
  );
});
