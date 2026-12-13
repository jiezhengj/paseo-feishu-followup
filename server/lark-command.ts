import { existsSync, readFileSync } from "node:fs";
import { win32 as windowsPath } from "node:path";

/**
 * Turns the configured `lark-cli` path into something `execFile` can spawn.
 *
 * On POSIX this is the identity function. On Windows an npm global install only
 * provides a `.cmd` shim, which `execFile` refuses to spawn without a shell, so
 * the shim is read and its JS entry point is run through the current node
 * binary instead. Nothing here ever goes through a shell: the result is still an
 * executable plus an argument array.
 */

export type LarkCommandFailure = "not_found" | "unresolvable_shim";

export class LarkCommandError extends Error {
  readonly failure: LarkCommandFailure;

  constructor(message: string, failure: LarkCommandFailure) {
    super(message);
    this.name = "LarkCommandError";
    this.failure = failure;
  }
}

export interface LarkInvocation {
  /** Executable to spawn, e.g. "lark-cli" (posix) or "C:\\...\\node.exe" (win32). */
  command: string;
  /** Args to place before the user args, e.g. [run.js] when running an npm .cmd shim through node. */
  prefixArgs: string[];
  /** What was resolved, for diagnostics; equals command on posix. */
  resolvedPath: string;
}

export interface ResolveLarkInvocationOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fileExists?: (path: string) => boolean;
  readTextFile?: (path: string) => string | null;
  execPath?: string;
}

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/** Order Windows itself searches: `.exe` beats `.cmd`, and `.ps1` is never considered. */
const SUPPORTED_EXTENSIONS = [".COM", ".EXE", ".BAT", ".CMD"] as const;

const SCRIPT_EXTENSION = /\.(?:js|mjs|cjs)$/i;
/** A quoted path ending in a JS extension; the shim usually contains exactly one. */
const QUOTED_SCRIPT = /"([^"\r\n]+\.(?:js|mjs|cjs))"/gi;
/** `%dp0%` / `%~dp0` both expand to the shim's own directory in cmd-shim output. */
const DP0_PLACEHOLDER = /%~?dp0%?/gi;

const NOT_FOUND_MESSAGE =
  "在 PATH 中找不到 lark-cli（Windows 请确认 lark-cli.cmd 存在，或在该项填入完整路径，" +
  "例如 C:\\Users\\<用户>\\AppData\\Roaming\\npm\\lark-cli.cmd；可用 where lark-cli 查找）";

function executableExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATHEXT ?? env.Pathext ?? DEFAULT_PATHEXT;
  const supported = SUPPORTED_EXTENSIONS as readonly string[];
  const result: string[] = [];
  for (const part of raw.split(";")) {
    const extension = part.trim().toUpperCase();
    if (extension && supported.includes(extension) && !result.includes(extension)) result.push(extension);
  }
  for (const extension of SUPPORTED_EXTENSIONS) {
    if (!result.includes(extension)) result.push(extension);
  }
  return result;
}

function pathDirectories(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATH ?? env.Path ?? "";
  return raw
    .split(";")
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
}

function findExecutable(
  cliPath: string,
  options: Required<Pick<ResolveLarkInvocationOptions, "fileExists" | "env">> & { extensions: string[] },
): string {
  const { env, fileExists, extensions } = options;
  if (/[\\/]/.test(cliPath)) {
    const hasExtension = windowsPath.extname(cliPath) !== "";
    const candidates = hasExtension ? [cliPath] : extensions.map((extension) => cliPath + extension.toLowerCase());
    for (const candidate of candidates) {
      if (fileExists(candidate)) return candidate;
    }
    return "";
  }
  for (const directory of pathDirectories(env)) {
    for (const extension of extensions) {
      const candidate = windowsPath.join(directory, cliPath + extension.toLowerCase());
      if (fileExists(candidate)) return candidate;
    }
  }
  return "";
}

/** Reads an npm cmd-shim and returns the JS entry it should run, when it can be found. */
function scriptFromShim(
  shimPath: string,
  text: string,
  fileExists: (path: string) => boolean,
): string | null {
  const quotes: string[] = [];
  for (const match of text.replace(/\r/g, "").matchAll(QUOTED_SCRIPT)) {
    const captured = match[1];
    if (captured) quotes.push(captured.trim());
  }
  const base = windowsPath.dirname(shimPath);
  for (let index = quotes.length - 1; index >= 0; index -= 1) {
    const raw = quotes[index];
    if (!raw) continue;
    const expanded = windowsPath.normalize(raw.replace(DP0_PLACEHOLDER, base));
    if (SCRIPT_EXTENSION.test(expanded) && fileExists(expanded)) return expanded;
  }
  return null;
}

/**
 * `@larksuite/cli`'s `scripts/run.js` spawns `../bin/lark-cli.exe` via
 * `execFileSync` without `windowsHide: true`, which flashes a console window
 * on every poll from a windowless daemon. When that sibling binary exists,
 * invoke it directly instead of going through `node + run.js`.
 */
function nativeBinaryForScript(
  scriptPath: string,
  fileExists: (path: string) => boolean,
): string | null {
  const candidate = windowsPath.normalize(
    windowsPath.join(windowsPath.dirname(scriptPath), "..", "bin", "lark-cli.exe"),
  );
  return fileExists(candidate) ? candidate : null;
}

/**
 * Resolves the configured CLI path into an executable plus fixed leading args.
 * Throws `LarkCommandError` with an actionable message when Windows resolution fails.
 */
export function resolveLarkInvocation(
  cliPath: string,
  options: ResolveLarkInvocationOptions = {},
): LarkInvocation {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const fileExists = options.fileExists ?? ((path: string) => {
    try {
      return existsSync(path);
    } catch {
      return false;
    }
  });

  if (platform !== "win32") {
    return { command: cliPath, prefixArgs: [], resolvedPath: cliPath };
  }

  const extensions = executableExtensions(env);
  const resolved = findExecutable(cliPath, { env, fileExists, extensions });
  if (!resolved) throw new LarkCommandError(NOT_FOUND_MESSAGE, "not_found");

  const lower = resolved.toLowerCase();
  if (lower.endsWith(".exe") || lower.endsWith(".com")) {
    return { command: resolved, prefixArgs: [], resolvedPath: resolved };
  }

  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    const readTextFile = options.readTextFile ?? ((path: string) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    });
    const text = readTextFile(resolved);
    const script = text === null ? null : scriptFromShim(resolved, text, fileExists);
    if (!script) {
      throw new LarkCommandError(
        `无法从 ${windowsPath.basename(resolved)} 解析出 JS 入口，` +
          "请把「lark-cli 路径」改成 lark-cli.exe 或该 .cmd 的完整路径",
        "unresolvable_shim",
      );
    }
    const nativeBin = nativeBinaryForScript(script, fileExists);
    if (nativeBin) {
      return {
        command: nativeBin,
        prefixArgs: [],
        resolvedPath: nativeBin,
      };
    }
    return {
      command: options.execPath ?? process.execPath,
      prefixArgs: [script],
      resolvedPath: resolved,
    };
  }

  throw new LarkCommandError(NOT_FOUND_MESSAGE, "not_found");
}

export function buildInvocation(
  cliPath: string,
  args: readonly string[],
  options: ResolveLarkInvocationOptions = {},
): { command: string; argv: string[] } {
  const invocation = resolveLarkInvocation(cliPath, options);
  return { command: invocation.command, argv: [...invocation.prefixArgs, ...args] };
}
