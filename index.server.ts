import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  closeFollowup,
  deleteFollowup,
  dispatchInboxToAgent,
  dispatchInboxToNewAgent,
  getState,
  listTriageOptions,
  markInboxItem,
  muteChat,
  refreshNow,
  reopenFollowup,
  runAiTriage,
  stateStream,
  testConnection,
  unmuteChat,
  upsertGroupBinding,
  removeGroupBinding,
} from "./shared/contracts.ts";
import { feishuSettings } from "./shared/settings.ts";
import { FEISHU_SYSTEM_PROMPT, buildFollowupTools } from "./server/agent-tools.ts";
import type { PaseoApiLike } from "./server/agent-waker.ts";
import { FeishuFollowupService } from "./server/service.ts";
import { resolveStateFile } from "./server/store.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(feishuSettings);

  const log = (message: string, error?: unknown) => {
    if (error === undefined) {
      console.log(`[paseo-feishu-followup] ${message}`);
      return;
    }
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    console.log(`[paseo-feishu-followup] ${message}: ${detail}`);
  };

  /** The live Paseo handle, captured from hook and tool contexts. */
  let latestPaseo: PaseoApiLike | null = null;

  const readSettings = async () => {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error("插件设置不合法，请到设置页检查");
    return state.values;
  };

  const service = new FeishuFollowupService({
    stateFile: resolveStateFile(),
    getSettings: readSettings,
    getPaseo: () => latestPaseo,
    log,
  });

  void service
    .load()
    .then(() => service.start())
    .catch((error) => log("加载飞书跟进状态失败", error));

  settings.subscribe(() => {
    void service.resync().catch((error) => log("应用新设置失败", error));
  });

  server.handle(getState, async () => service.state());

  server.handle(testConnection, async (input) =>
    service.testConnection({ larkCliPath: input.larkCliPath, larkProfile: input.larkProfile }),
  );

  server.handle(refreshNow, async (input) => service.refresh(input.scope));

  server.handle(closeFollowup, async (input) => service.closeFollowup(input.id));

  server.handle(deleteFollowup, async (input) => service.deleteFollowup(input.id));

  server.handle(markInboxItem, async (input) => service.markInboxItem(input.messageId, input.status));

  server.handle(reopenFollowup, async (input) => service.reopenFollowup(input.id));

  server.handle(muteChat, async (input) =>
    service.muteChat(input.chatId, input.chatName, input.durationHours),
  );

  server.handle(unmuteChat, async (input) => service.unmuteChat(input.chatId));

  server.handle(upsertGroupBinding, async (input) => service.upsertGroupBinding(input));

  server.handle(removeGroupBinding, async (input) => service.removeGroupBinding(input));

  server.handle(dispatchInboxToAgent, async (input) =>
    service.dispatchToAgent(input.messageIds, input.agentId, input.alsoFollowup),
  );

  server.handle(dispatchInboxToNewAgent, async (input) =>
    service.dispatchToNewAgent(
      input.messageIds,
      input.workspaceId,
      input.provider,
      input.alsoFollowup,
    ),
  );

  server.handle(listTriageOptions, async () => service.listTriageOptions());

  server.handle(runAiTriage, async (input) =>
    service.runTriage({
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      profileId: input.profileId,
      provider: input.provider,
      model: input.model,
    }),
  );

  server.handle(stateStream, (_input, context) => {
    let closed = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    const emit = async () => {
      if (closed) return;
      try {
        const state = await service.state();
        if (!closed) context.push(state);
      } catch (error) {
        log("推送状态失败", error);
      }
    };

    void emit();
    timer = setInterval(() => void emit(), 3000);
    timer.unref?.();

    return new Promise<void>((resolve) => {
      const finish = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        resolve();
      };
      if (context.signal.aborted) {
        finish();
        return;
      }
      context.signal.addEventListener("abort", finish, { once: true });
    });
  });

  server.addHook("agent.open.before", async (payload, context) => {
    latestPaseo = context.paseo;
    const request = payload.request;

    const existing = new Set(request.tools.map((tool) => tool.name));
    const tools = buildFollowupTools({
      service,
      callerAgentId: request.agentId,
      labels: request.labels ?? null,
      parentAgentId: null,
    }).filter((tool) => !existing.has(tool.name));

    const prompts = request.appendSystemPrompt ?? [];
    const nextPrompts = prompts.includes(FEISHU_SYSTEM_PROMPT)
      ? prompts
      : [...prompts, FEISHU_SYSTEM_PROMPT];

    if (tools.length === 0 && nextPrompts === prompts) return request;

    return {
      ...request,
      tools: tools.length > 0 ? [...request.tools, ...tools] : request.tools,
      appendSystemPrompt: nextPrompts,
    };
  });

  log("插件已启动");

  return () => {
    service.stop();
    latestPaseo = null;
  };
}
