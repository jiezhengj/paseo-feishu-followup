import { execFile } from "node:child_process";
import type { PluginHookContext } from "@getpaseo/plugin/server";

export type PaseoApiLike = PluginHookContext["paseo"];

export type CommandRunner = (command: string, args: readonly string[]) => Promise<{ stdout: string }>;

function defaultRunner(command: string, args: readonly string[]): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", windowsHide: true },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout ?? "") });
      },
    );
  });
}

export interface AgentWaker {
  /** Delivers `text` to an existing agent. SDK first, `paseo send` as the fallback. */
  wake(agentId: string, text: string): Promise<{ via: "sdk" | "cli" }>;
}

export interface AgentWakerOptions {
  getPaseo: () => PaseoApiLike | null;
  log: (message: string, error?: unknown) => void;
  run?: CommandRunner;
}

export function createAgentWaker(options: AgentWakerOptions): AgentWaker {
  const run = options.run ?? defaultRunner;

  return {
    async wake(agentId, text) {
      const target = agentId.trim();
      if (!target) throw new Error("缺少目标会话 id");
      const api = options.getPaseo();
      if (api) {
        try {
          await api.agents.ref(target).send(text, { activeTurnBehavior: "queue" });
          return { via: "sdk" };
        } catch (error) {
          options.log(`SDK 唤醒 ${target} 失败，改用命令行`, error);
        }
      }

      try {
        await run("paseo", [
          "send",
          target,
          "--prompt",
          text,
          "--behavior",
          "queue",
          "--no-wait",
          "--json",
        ]);
        return { via: "cli" };
      } catch (error) {
        options.log(`命令行唤醒 ${target} 失败`, error);
        throw new Error(`无法唤醒会话 ${target}`);
      }
    },
  };
}

export interface CreateAgentInput {
  workspaceId: string;
  provider?: string;
  /** Model id inside the provider, e.g. a cheaper model for light work. */
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  systemPrompt?: string;
  prompt: string;
  title?: string;
}

export interface CreateAgentResult {
  agentId: string;
  provider: string;
}

/**
 * Creates a fresh agent inside an existing workspace. When the caller does not
 * name a provider, the first provider the daemon reports as available is used,
 * so the plugin never hardcodes a vendor.
 */
export async function createAgentInWorkspace(
  api: PaseoApiLike,
  input: CreateAgentInput,
): Promise<CreateAgentResult> {
  const workspaceId = input.workspaceId.trim();
  if (!workspaceId) throw new Error("缺少工作区 id");

  let provider = (input.provider ?? "").trim();
  if (!provider) {
    const availability = await api.providers.listAvailable();
    provider = availability.providers.find((entry) => entry.available)?.provider ?? "";
  }
  if (!provider) throw new Error("没有可用的 Paseo 提供方，请先配置一个");

  const model = (input.model ?? "").trim();
  const modeId = (input.modeId ?? "").trim();
  const thinkingOptionId = (input.thinkingOptionId ?? "").trim();
  const systemPrompt = (input.systemPrompt ?? "").trim();

  const handle = await api.workspaces.ref(workspaceId).agents.create({
    config: {
      provider,
      ...(model ? { model } : {}),
      ...(modeId ? { modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
    },
    prompt: input.prompt,
    title: input.title,
  });

  return { agentId: handle.id, provider };
}

/**
 * Creates an agent in a brand new workspace for a directory. Used by the inbox
 * when the user asks for a new session but names no workspace yet.
 */
export async function createAgentInDirectory(
  api: PaseoApiLike,
  input: {
    cwd: string;
    provider?: string;
    model?: string;
    modeId?: string;
    thinkingOptionId?: string;
    systemPrompt?: string;
    prompt: string;
    title?: string;
  },
): Promise<CreateAgentResult> {
  const cwd = input.cwd.trim();
  if (!cwd) throw new Error("缺少工作目录");

  let provider = (input.provider ?? "").trim();
  if (!provider) {
    const availability = await api.providers.listAvailable();
    provider = availability.providers.find((entry) => entry.available)?.provider ?? "";
  }
  if (!provider) throw new Error("没有可用的 Paseo 提供方，请先配置一个");

  const model = (input.model ?? "").trim();
  const modeId = (input.modeId ?? "").trim();
  const thinkingOptionId = (input.thinkingOptionId ?? "").trim();
  const systemPrompt = (input.systemPrompt ?? "").trim();

  const handle = await api.agents.create({
    config: {
      provider,
      ...(model ? { model } : {}),
      ...(modeId ? { modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
    },
    cwd,
    prompt: input.prompt,
    title: input.title,
  });

  return { agentId: handle.id, provider };
}
