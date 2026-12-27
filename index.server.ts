import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  closeFollowup,
  deleteFollowup,
  dispatchInboxToAgent,
  dispatchInboxToNewAgent,
  getState,
  listAgentTargets,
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
import type { FeishuSettingsValues } from "./shared/settings.ts";
import { buildFollowupTools, upsertFeishuSystemPrompt } from "./server/agent-tools.ts";
import type { PaseoApiLike } from "./server/agent-waker.ts";
import { createLarkClient } from "./server/lark-client.ts";
import type { LarkClient } from "./server/lark-client.ts";
import { detectOutboundSends } from "./server/send-detector.ts";
import type { OutboundSend } from "./server/send-detector.ts";
import { resolveAutoFollowTarget } from "./server/target-routing.ts";
import { FeishuFollowupService } from "./server/service.ts";
import { resolveStateFile } from "./server/store.ts";
import { pageCutTurnStart, selectTurnEntries } from "./server/turn-entries.ts";

/** The parts of a tool-call detail the send detector can read. */
interface ToolCallDetailLike {
  type: string;
  command?: string;
  output?: unknown;
  input?: unknown;
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

/**
 * A provider reports a shell call as `shell`; a harness without shell details
 * falls back to `unknown`, where the command string still sits in `input`.
 */
function sendsFromDetail(detail: ToolCallDetailLike): OutboundSend[] {
  if (detail.type === "shell") {
    return detectOutboundSends(detail.command ?? "", asText(detail.output));
  }
  if (detail.type !== "unknown") return [];
  const input = detail.input;
  if (!asText(input).includes("lark-cli")) return [];
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const command = typeof record.command === "string" ? record.command : "";
  if (!command) return [];
  return detectOutboundSends(command, asText(detail.output));
}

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

  /** Session labels captured on open so subagents can route auto-follow to their parent. */
  const agentLabels = new Map<string, Readonly<Record<string, string>>>();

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
  server.handle(listAgentTargets, async (input) =>
    service.listAgentTargets({
      includeSubagents: input.includeSubagents,
      limit: input.limit,
    }),
  );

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

  /**
   * Resolves the chat a single outbound message landed in: the sent message
   * itself first, then the message it replied to, then the command's own
   * `--chat-id`, and finally a `--user-id` reverse lookup.
   */
  const resolveSendTarget = async (
    client: LarkClient,
    send: OutboundSend,
  ): Promise<{ chatId: string; threadId: string } | null> => {
    const ids = [...send.sentMessageIds];
    if (send.messageId) ids.push(send.messageId);
    if (ids.length > 0) {
      try {
        const messages = await client.getMessages(ids);
        const sent = send.sentMessageIds.length > 0
          ? messages.find((message) => send.sentMessageIds.includes(message.messageId) && message.chatId !== "")
          : undefined;
        const target = sent ?? messages.find((message) => message.chatId !== "");
        if (target) return { chatId: target.chatId, threadId: target.threadId };
      } catch (error) {
        log("读取已发消息详情失败", error);
      }
    }
    if (send.chatId) return { chatId: send.chatId, threadId: "" };
    if (send.userId) {
      try {
        const messages = await client.listChatMessages({ userId: send.userId, pageSize: 1, order: "desc" });
        const peer = messages.find((message) => message.chatId !== "");
        if (peer) return { chatId: peer.chatId, threadId: peer.threadId };
      } catch (error) {
        log(`反查飞书用户 ${send.userId} 的私聊失败`, error);
      }
    }
    return null;
  };

  /** Tail sizes tried when reading the turn that just finished back. */
  const AUTO_FOLLOW_PAGE_LIMITS: readonly number[] = [50, 200];

  /**
   * After each turn, look at the shell commands the agent ran. A real lark-cli
   * send attaches a follow-up to the session that sent it, so the colleague's
   * reply wakes that session instead of only landing in the inbox. Any failure
   * is logged and swallowed: the host must never see this hook fail.
   */
  server.addHook("agent.turn.after", async (payload, context) => {
    latestPaseo = context.paseo;
    try {
      const values: FeishuSettingsValues = await readSettings();
      if (!values.followupEnabled || !values.autoFollowAfterSend) return;

      // `wholeTurns` only reaches the daemon when the plugin's client already
      // holds the server's feature flags; without them it is dropped without a
      // word, so a `limit: 1` page is the last row alone (`assistant_message`)
      // and the turn's commands are never seen. Read a wide slice instead, and
      // widen it again if the page cut the turn's beginning off.
      let limit: number = AUTO_FOLLOW_PAGE_LIMITS[0];
      let page = await context.paseo.agents.ref(payload.agent.id).timeline.refetch({
        direction: "tail",
        limit,
        wholeTurns: true,
      });
      let pageEntries = page.entries.length;
      let entries = selectTurnEntries(page.entries, payload.turnId);
      for (const wider of AUTO_FOLLOW_PAGE_LIMITS.slice(1)) {
        if (!pageCutTurnStart(page.entries, entries, limit)) break;
        limit = wider;
        page = await context.paseo.agents.ref(payload.agent.id).timeline.refetch({
          direction: "tail",
          limit,
          wholeTurns: true,
        });
        pageEntries = page.entries.length;
        entries = selectTurnEntries(page.entries, payload.turnId);
      }
      if (entries.length === 0) {
        log(`本轮时间线里没有 turn=${String(payload.turnId)} 的记录（读到 ${pageEntries} 条），跳过自动跟进`);
        return;
      }

      const client = createLarkClient({ cliPath: values.larkCliPath, profile: values.larkProfile });
      let sends = 0;
      let created = 0;
      for (const entry of entries) {
        const item = entry.item;
        if (item.type !== "tool_call") continue;
        for (const send of sendsFromDetail(item.detail)) {
          // A bot-identity send is not the user speaking; do not follow it.
          if (send.asIdentity === "bot") continue;
          sends += 1;
          const target = await resolveSendTarget(client, send);
          if (!target) {
            log(
              `识别到外发飞书消息，但找不到它落在哪个聊天：会话 ${send.chatId || "(空)"} / 用户 ${send.userId || "(空)"} / 消息 ${send.sentMessageIds.join(",") || send.messageId || "(空)"}`,
            );
            continue;
          }
          const routed = resolveAutoFollowTarget({
            senderAgentId: payload.agent.id,
            parentAgentId: payload.agent.parentAgentId,
            labels: agentLabels.get(payload.agent.id) ?? null,
          });
          if (routed.targetAgentId !== payload.agent.id) {
            log(`自动跟进归属父级会话 ${routed.targetAgentId}（发消息子会话 ${payload.agent.id}）`);
          }
          log(`识别到外发飞书消息：${target.chatId}`);
          const result = await service.autoWatch({
            chatId: target.chatId,
            threadId: target.threadId,
            sentMessageId: send.sentMessageIds[0] ?? send.messageId,
            targetAgentId: routed.targetAgentId,
            senderAgentId: payload.agent.id,
            targetWorkspaceId: payload.agent.workspaceId,
            autoFollowGroupChat: values.autoFollowGroupChat,
            settings: values,
          });
          if (result.created) created += 1;
          log(`自动跟进结果：${result.created ? `已建立 ${result.id ?? ""}` : `跳过（${result.reason}）`} · ${target.chatId}`);
        }
      }
      // One summary per hook run, so a missed follow-up can be traced without
      // guessing whether the hook ran at all.
      log(
        `自动跟进：turn=${String(payload.turnId)} 条目 ${entries.length}/${pageEntries} 命中 ${sends} 条发送，建立 ${created} 条`,
      );
    } catch (error) {
      log("自动跟进检查失败", error);
    }
  });

  // Do NOT release follow-ups on agent.close.after: Paseo recycles an idle
  // agent runtime after ~1 hour (`Collected idle agent runtime`), which also
  // fires agent.close.after even though the sleeping session can still be
  // woken normally. Only agent.archive.after means the agent is retired.
  server.addHook("agent.archive.after", async (payload) => {
    agentLabels.delete(payload.agent.id);
    try {
      await service.releaseFollowupsOfAgent(payload.agent.id);
    } catch (error) {
      log("释放已归档会话的跟进失败", error);
    }
  });

  server.addHook("agent.open.before", async (payload, context) => {
    latestPaseo = context.paseo;
    const request = payload.request;
    if (request.labels) agentLabels.set(request.agentId, request.labels);
    else agentLabels.delete(request.agentId);

    const existing = new Set(request.tools.map((tool) => tool.name));
    const tools = buildFollowupTools({
      service,
      callerAgentId: request.agentId,
      labels: request.labels ?? null,
      parentAgentId: null,
    }).filter((tool) => !existing.has(tool.name));

    const prompts = request.appendSystemPrompt ?? [];
    const mergedPrompts = upsertFeishuSystemPrompt(prompts);
    const promptsChanged =
      mergedPrompts.length !== prompts.length ||
      mergedPrompts.some((prompt, index) => prompt !== prompts[index]);
    const nextPrompts = promptsChanged ? mergedPrompts : prompts;

    if (tools.length === 0 && !promptsChanged) return request;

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
