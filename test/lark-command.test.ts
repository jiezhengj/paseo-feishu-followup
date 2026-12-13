import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { win32 as windowsPath } from "node:path";
import test from "node:test";
import { createExecFileRunner } from "../server/lark-client.ts";
import {
  buildInvocation,
  LarkCommandError,
  resolveLarkInvocation,
} from "../server/lark-command.ts";

/**
 * Windows resolution never touches the real filesystem here: every lookup goes
 * through the injected `fileExists` / `readTextFile`, so the tests can describe
 * an npm install without one existing.
 */

const NPM_DIR = "C:\\Users\\me\\AppData\\Roaming\\npm";
const CMD_PATH = `${NPM_DIR}\\lark-cli.cmd`;
const EXE_PATH = `${NPM_DIR}\\lark-cli.exe`;
const NODE = "C:\\Program Files\\nodejs\\node.exe";
const RUN_JS = "node_modules\\@larksuite\\cli\\scripts\\run.js";
const NATIVE_EXE = `${NPM_DIR}\\node_modules\\@larksuite\\cli\\bin\\lark-cli.exe`;

/** A trimmed version of the cmd-shim npm writes for `lark-cli`. */
function cmdShim(placeholder = "%dp0%"): string {
  return `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "${placeholder}\\${RUN_JS}" %*
`;
}

const CMD_SHIM = cmdShim();
const CMD_SHIM_TILDE = cmdShim("%~dp0");

function fakeFiles(entries: Record<string, string>): {
  fileExists: (path: string) => boolean;
  readTextFile: (path: string) => string | null;
} {
  const lookup = new Map(Object.entries(entries).map(([path, text]) => [path.toLowerCase(), text]));
  return {
    fileExists: (path) => lookup.has(path.toLowerCase()) || /run\.js$/.test(path.toLowerCase()),
    readTextFile: (path) => lookup.get(path.toLowerCase()) ?? null,
  };
}

const WIN_ENV: NodeJS.ProcessEnv = {
  Path: `C:\\Windows\\system32;${NPM_DIR}`,
  PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.PS1",
};

test("win32 runs an npm .cmd shim through node when only the shim exists", () => {
  const files = fakeFiles({ [CMD_PATH]: CMD_SHIM });
  const invocation = resolveLarkInvocation("lark-cli", {
    platform: "win32",
    env: WIN_ENV,
    execPath: NODE,
    ...files,
  });

  assert.equal(invocation.command, NODE);
  assert.equal(invocation.resolvedPath, CMD_PATH);
  assert.equal(invocation.prefixArgs.length, 1);
  const script = invocation.prefixArgs[0] ?? "";
  assert.match(script, /run\.js$/);
  assert.equal(windowsPath.isAbsolute(script), true);
  assert.ok(script.includes(RUN_JS), `script: ${script}`);
  assert.equal(script.endsWith(`\\${RUN_JS}`), true);
});

test("win32 prefers the package's native lark-cli.exe over node + run.js", () => {
  const files = fakeFiles({ [CMD_PATH]: CMD_SHIM, [NATIVE_EXE]: "" });
  const invocation = resolveLarkInvocation("lark-cli", {
    platform: "win32",
    env: WIN_ENV,
    execPath: NODE,
    ...files,
  });

  assert.equal(invocation.command, NATIVE_EXE);
  assert.deepEqual(invocation.prefixArgs, []);
  assert.equal(invocation.resolvedPath, NATIVE_EXE);
});

test("win32 prefers a real .exe over the .cmd shim", () => {
  const files = fakeFiles({ [CMD_PATH]: CMD_SHIM, [EXE_PATH]: "" });
  const invocation = resolveLarkInvocation("lark-cli", {
    platform: "win32",
    env: WIN_ENV,
    execPath: NODE,
    ...files,
  });

  assert.equal(invocation.command, EXE_PATH);
  assert.deepEqual(invocation.prefixArgs, []);
  assert.equal(invocation.resolvedPath, EXE_PATH);
});

test("win32 resolves %dp0% against the dirname of an absolute .cmd path", () => {
  const shimPath = "C:\\tools\\lark-cli.cmd";
  const files = fakeFiles({ [shimPath]: CMD_SHIM });
  const invocation = resolveLarkInvocation(shimPath, {
    platform: "win32",
    env: WIN_ENV,
    execPath: NODE,
    ...files,
  });

  assert.equal(invocation.command, NODE);
  assert.deepEqual(invocation.prefixArgs, [
    windowsPath.normalize(`C:\\tools\\${RUN_JS}`),
  ]);
});

test("win32 also understands the %~dp0 shim spelling", () => {
  const files = fakeFiles({ [CMD_PATH]: CMD_SHIM_TILDE });
  assert.ok(CMD_SHIM_TILDE.includes("%~dp0\\"), "fixture should use %~dp0");
  const invocation = resolveLarkInvocation("lark-cli", {
    platform: "win32",
    env: WIN_ENV,
    execPath: NODE,
    ...files,
  });

  assert.equal(invocation.command, NODE);
  assert.equal(
    invocation.prefixArgs[0],
    windowsPath.normalize(`${NPM_DIR}\\${RUN_JS}`),
  );
});

test("win32 explains where to find lark-cli when nothing resolves", () => {
  const files = fakeFiles({});
  assert.throws(
    () =>
      resolveLarkInvocation("lark-cli", {
        platform: "win32",
        env: WIN_ENV,
        execPath: NODE,
        ...files,
      }),
    (error: unknown) => {
      assert.ok(error instanceof LarkCommandError);
      assert.equal(error.failure, "not_found");
      assert.match(error.message, /where lark-cli/);
      assert.match(error.message, /\.cmd/);
      return true;
    },
  );
});

test("win32 reports a shim it cannot read as unresolvable instead of guessing", () => {
  const shimPath = "C:\\tools\\lark-cli.cmd";
  const files = fakeFiles({ [shimPath]: "@ECHO off\r\nrem no js entry here\r\n" });
  assert.throws(
    () =>
      resolveLarkInvocation(shimPath, {
        platform: "win32",
        env: WIN_ENV,
        execPath: NODE,
        ...files,
      }),
    (error: unknown) => {
      assert.ok(error instanceof LarkCommandError);
      assert.equal(error.failure, "unresolvable_shim");
      assert.match(error.message, /lark-cli\.cmd/);
      assert.match(error.message, /lark-cli\.exe/);
      return true;
    },
  );
});

test("posix keeps the configured command as-is", () => {
  const invocation = resolveLarkInvocation("lark-cli", { platform: "linux" });
  assert.equal(invocation.command, "lark-cli");
  assert.equal(invocation.resolvedPath, "lark-cli");
  assert.deepEqual(invocation.prefixArgs, []);

  const explicit = buildInvocation("/opt/lark-cli", ["--as", "user", "whoami"], {
    platform: "darwin",
  });
  assert.equal(explicit.command, "/opt/lark-cli");
  assert.deepEqual(explicit.argv, ["--as", "user", "whoami"]);
});

test("the execFile runner spawns node plus the shim script on win32 with windowsHide", async () => {
  const files = fakeFiles({ [CMD_PATH]: CMD_SHIM });
  const spawned: Array<{
    command: string;
    args: readonly string[];
    options: Record<string, unknown>;
  }> = [];
  const fakeExecFile = ((
    command: string,
    args: readonly string[],
    options: Record<string, unknown>,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    spawned.push({ command, args: [...args], options });
    callback(null, '{"ok":true}', "");
    return undefined;
  }) as unknown as typeof execFile;

  const runner = createExecFileRunner({
    platform: "win32",
    env: WIN_ENV,
    execPath: NODE,
    execFileFn: fakeExecFile,
    ...files,
  });

  const result = await runner("lark-cli", ["--as", "user", "whoami", "--json"], {
    timeoutMs: 5_000,
  });

  assert.equal(result.stdout, '{"ok":true}');
  assert.equal(spawned.length, 1);
  const call = spawned[0];
  assert.ok(call);
  assert.equal(call.command, NODE);
  assert.equal(call.options.windowsHide, true);
  const script = call.args[0] ?? "";
  assert.match(script, /run\.js$/);
  assert.deepEqual(call.args.slice(1), ["--as", "user", "whoami", "--json"]);
});

test("the execFile runner spawns the native lark-cli.exe directly with windowsHide when present", async () => {
  const files = fakeFiles({ [CMD_PATH]: CMD_SHIM, [NATIVE_EXE]: "" });
  const spawned: Array<{
    command: string;
    args: readonly string[];
    options: Record<string, unknown>;
  }> = [];
  const fakeExecFile = ((
    command: string,
    args: readonly string[],
    options: Record<string, unknown>,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    spawned.push({ command, args: [...args], options });
    callback(null, '{"ok":true}', "");
    return undefined;
  }) as unknown as typeof execFile;

  const runner = createExecFileRunner({
    platform: "win32",
    env: WIN_ENV,
    execPath: NODE,
    execFileFn: fakeExecFile,
    ...files,
  });

  const result = await runner("lark-cli", ["--as", "user", "whoami", "--json"], {
    timeoutMs: 5_000,
  });

  assert.equal(result.stdout, '{"ok":true}');
  assert.equal(spawned.length, 1);
  const call = spawned[0];
  assert.ok(call);
  assert.equal(call.command, NATIVE_EXE);
  assert.equal(call.options.windowsHide, true);
  assert.deepEqual(call.args, ["--as", "user", "whoami", "--json"]);
});

test("the runner surfaces an unresolvable Windows path as LarkCommandError", async () => {
  const files = fakeFiles({});
  const runner = createExecFileRunner({
    platform: "win32",
    env: WIN_ENV,
    execPath: NODE,
    ...files,
  });

  await assert.rejects(
    () => runner("lark-cli", ["whoami"], { timeoutMs: 5_000 }),
    (error: unknown) => {
      assert.ok(error instanceof LarkCommandError);
      assert.equal(error.failure, "not_found");
      return true;
    },
  );
});
