import { spawn, type ChildProcess } from "node:child_process";
import type { FeishuSettingsValues } from "../shared/settings.ts";
import type { BotEventState, RawLarkMessage } from "../shared/types.ts";
import {
  buildReplyWakeText,
  selectNewReplies,
} from "./followup-engine.ts";
import {
  bindingShouldTrigger,
  buildBindingWakePrompt,
  isBotMessage,
  parseGroupAllowlist,
  selectInboxCandidates,
  toInboxItem,
} from "./inbox-engine.ts";
import { normalizeChatKind } from "./lark-client.ts";
import { resolveLarkInvocation } from "./lark-command.ts";
import { isQuietHours } from "./quiet-hours.ts";
import { pruneMutedChats, type FeishuStore } from "./store.ts";

const RECONNECT_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 300_000] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(source: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/**
 * Parses one NDJSON line emitted by `lark-cli event consume im.message.receive_v1 --as bot`.
 */
export function parseBotMessageEvent(line: string, myOpenId: string): RawLarkMessage | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const messageId = readString(parsed, "message_id", "id");
  const chatId = readString(parsed, "chat_id");
  if (!messageId || !chatId) return null;

  const senderType = readString(parsed, "sender_type") || "user";
  const senderId = readString(parsed, "sender_id");
  const chatType = normalizeChatKind(readString(parsed, "chat_type"), "group");
  const own = myOpenId.trim();

  let mentionedMe = false;
  if (Array.isArray(parsed.mentions)) {
    for (const entry of parsed.mentions) {
      if (!isRecord(entry)) continue;
      const id = readString(entry, "id", "open_id");
      const key = readString(entry, "key");
      if (key === "@_all" || id === "all" || (own !== "" && id === own)) {
        mentionedMe = true;
        break;
      }
    }
  }

  return {
    messageId,
    chatId,
    chatType,
    chatName: readString(parsed, "chat_name"),
    senderId,
    senderName: readString(parsed, "sender_name"),
    senderType,
    isBot: senderType.toLowerCase() !== "user",
    content: readString(parsed, "content"),
    msgType: readString(parsed, "message_type", "msg_type"),
    createTime: readString(parsed, "create_time", "timestamp"),
    threadId: readString(parsed, "thread_id"),
    deleted: false,
    appLink: readString(parsed, "message_app_link", "app_link"),
    mentionedMe,
  };
}

export interface BotEventEngineDeps {
  store: FeishuStore;
  getSettings: () => Promise<FeishuSettingsValues>;
  wake: (agentId: string, text: string) => Promise<unknown>;
  log: (message: string, error?: unknown) => void;
  now?: () => number;
  spawnFn?: typeof spawn;
  onStateChange?: () => void;
}

/**
 * Zero-quota real-time listener, backed by
 * `lark-cli event consume im.message.receive_v1 --as bot`.
 *
 * Runs whenever the bot stream can feed something: the always-on inbox
 * (`inboxEnabled` + at least one collectable kind), an enabled group binding,
 * or an active bot-backed follow-up. Pulling the bot into a group is therefore
 * enough to get its messages into the inbox without binding that group. Stops
 * cleanly via stdin close / SIGTERM when none of those remain.
 */
export class BotEventEngine {
  private child: ChildProcess | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private activeConfigKey = "";
  private retryAttempt = 0;
  private stdoutBuffer = "";
  private state: BotEventState = {
    status: "idle",
    message: "收件箱或群绑定均未启用，机器人事件监听待机（0 API 额度）",
    eventsReceived: 0,
    lastEventAt: null,
  };

  private readonly deps: BotEventEngineDeps;

  constructor(deps: BotEventEngineDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  snapshot(): BotEventState {
    return { ...this.state };
  }

  start(): void {
    this.stopped = false;
    void this.sync();
  }

  stop(): void {
    this.stopped = true;
    this.clearReconnect();
    this.stopChild();
    this.updateState({
      status: "idle",
      message: "机器人事件监听已停止",
    });
  }

  async sync(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.deps.store.load();
      const settings = await this.deps.getSettings();
      const snapshot = this.deps.store.snapshot();
      const enabledBindings = snapshot.groupBindings.filter(
        (binding) => binding.enabled && binding.targetAgentId.trim() !== "",
      );
      const activeBotFollowups = snapshot.followups.filter(
        (item) => item.status === "active" && item.botBacked === true,
      );

      // The bot stream is the only zero-quota path into the inbox, so it must
      // stay up whenever the inbox would accept at least one kind of message.
      const inboxWanted =
        settings.inboxEnabled &&
        (settings.inboxIncludeMentions || settings.inboxIncludeGroupMessages);

      if (
        !inboxWanted &&
        enabledBindings.length === 0 &&
        activeBotFollowups.length === 0
      ) {
        this.clearReconnect();
        this.stopChild();
        this.activeConfigKey = "";
        this.retryAttempt = 0;
        this.updateState({
          status: "idle",
          message: "收件箱未开启群消息接收，且无启用的群绑定或机器人群跟进，事件监听待机（0 API 额度）",
        });
        return;
      }

      // An inbox-only stream never had to exist before, so do not spawn it on a
      // machine where Feishu was never connected: myOpenId is only written after
      // a successful `lark-cli` identity check.
      if (
        inboxWanted &&
        enabledBindings.length === 0 &&
        activeBotFollowups.length === 0 &&
        snapshot.meta.myOpenId.trim() === ""
      ) {
        this.clearReconnect();
        this.stopChild();
        this.activeConfigKey = "";
        this.retryAttempt = 0;
        this.updateState({
          status: "idle",
          message: "尚未连接飞书身份，收件箱无法通过机器人事件流接收群消息（0 API 额度）",
        });
        return;
      }

      const configKey = `${settings.larkCliPath}\u0000${settings.larkProfile}`;
      if (this.child && this.activeConfigKey === configKey) {
        return;
      }

      this.clearReconnect();
      this.stopChild();
      this.activeConfigKey = configKey;
      this.launch(settings);
    } catch (error) {
      this.deps.log("同步机器人事件监听失败", error);
    }
  }

  /** Exposed so unit tests can feed synthetic NDJSON lines without spawning a subprocess. */
  async handleEventLine(line: string): Promise<boolean> {
    await this.deps.store.load();
    const state = this.deps.store.snapshot();
    const message = parseBotMessageEvent(line, state.meta.myOpenId);
    if (!message) return false;

    const now = this.now();
    this.updateState({
      eventsReceived: this.state.eventsReceived + 1,
      lastEventAt: now,
    });

    if (message.chatType !== "group") return false;
    if (isBotMessage(message)) return false;
    const myOpenId = state.meta.myOpenId.trim();
    if (myOpenId !== "" && message.senderId === myOpenId) return false;

    let deliveredAny = false;

    // 1) Deliver to active bot-backed follow-ups for this group / thread (0 API calls).
    const matchingFollowups = state.followups.filter(
      (item) =>
        item.status === "active" &&
        item.botBacked === true &&
        item.chatId === message.chatId,
    );
    for (const followup of matchingFollowups) {
      const replies = selectNewReplies([message], followup, myOpenId);
      if (replies.length === 0) continue;
      try {
        await this.deps.wake(followup.targetAgentId, buildReplyWakeText(followup, replies, now));
      } catch (error) {
        this.deps.log(`机器人事件唤醒跟进会话失败：${followup.targetAgentId}`, error);
        continue;
      }
      deliveredAny = true;
      await this.deps.store.update((draft) => {
        const target = draft.followups.find((entry) => entry.id === followup.id);
        if (target) {
          target.seenMessageIds = [
            ...new Set([...target.seenMessageIds, message.messageId]),
          ].slice(-200);
          target.replyCount += 1;
          target.lastReplyAt = now;
          target.updatedAt = now;
        }
        draft.seenMessageIds = [
          ...new Set([...draft.seenMessageIds, message.messageId]),
        ].slice(-3000);
      });
    }

    // 2) Deliver to enabled group bindings (skip if muted or already known).
    const mutedChats = pruneMutedChats(state.mutedChats, now);
    const muted = mutedChats.some((entry) => entry.chatId === message.chatId);
    const known = new Set([
      ...state.inboxItems.map((item) => item.messageId),
      ...state.seenMessageIds,
    ]);

    const settings = await this.deps.getSettings();
    const binding = muted
      ? undefined
      : state.groupBindings.find(
          (candidate) => candidate.enabled && candidate.chatId === message.chatId,
        );

    if (binding && !known.has(message.messageId)) {
      const enriched: RawLarkMessage = {
        ...message,
        chatName:
          message.chatName || binding.chatName || state.chatCache[message.chatId]?.name || "",
      };
      const item = toInboxItem(enriched, now);
      if (bindingShouldTrigger(binding, item)) {
        try {
          await this.deps.wake(binding.targetAgentId, buildBindingWakePrompt(item, binding));
        } catch (error) {
          this.deps.log(`机器人事件唤起绑定会话失败：${binding.chatId}`, error);
          return deliveredAny;
        }

        item.dispatchedAt = now;
        item.dispatchedAgentId = binding.targetAgentId;

        await this.deps.store.update((draft) => {
          if (!draft.inboxItems.some((entry) => entry.messageId === item.messageId)) {
            draft.inboxItems = [...draft.inboxItems, item];
          }
          draft.seenMessageIds = [
            ...new Set([...draft.seenMessageIds, item.messageId]),
          ].slice(-3000);
          const target = draft.groupBindings.find((entry) => entry.id === binding.id);
          if (target) {
            target.lastTriggeredAt = now;
            target.triggerCount += 1;
            target.updatedAt = now;
          }
        });
        // The binding already reported this message: never add a second card.
        return true;
      }
    }

    // 3) Unbound groups: the bot stream drops the message straight into the
    // inbox, with zero Feishu API calls and no per-group binding required.
    if (!settings.inboxEnabled) return deliveredAny;
    if (!settings.inboxIncludeMentions && !settings.inboxIncludeGroupMessages) {
      return deliveredAny;
    }
    if (
      settings.quietHoursEnabled &&
      isQuietHours(now, settings.quietHoursStart, settings.quietHoursEnd)
    ) {
      return deliveredAny;
    }

    const consumed = new Set<string>();
    for (const entry of state.followups) {
      if (entry.status !== "active") continue;
      for (const id of entry.baselineMessageIds) consumed.add(id);
      for (const id of entry.seenMessageIds) consumed.add(id);
    }
    if (deliveredAny) consumed.add(message.messageId);

    const enriched: RawLarkMessage = {
      ...message,
      chatName: message.chatName || state.chatCache[message.chatId]?.name || "",
    };
    const candidates = selectInboxCandidates([enriched], {
      myOpenId,
      includeP2p: false,
      includeMentions: settings.inboxIncludeMentions,
      includeGroupMessages: settings.inboxIncludeGroupMessages,
      groupAllowlist: parseGroupAllowlist(settings.inboxGroupAllowlist),
      filterBots: settings.inboxFilterBots,
      knownIds: known,
      consumedByFollowups: consumed,
      mutedChatIds: new Set(mutedChats.map((entry) => entry.chatId)),
    });
    if (candidates.length === 0) return deliveredAny;

    const fresh = candidates.map((candidate) => toInboxItem(candidate, now));
    await this.deps.store.update((draft) => {
      const existing = new Set(draft.inboxItems.map((entry) => entry.messageId));
      draft.inboxItems = [
        ...draft.inboxItems,
        ...fresh.filter((item) => !existing.has(item.messageId)),
      ];
      draft.seenMessageIds = [
        ...new Set([...draft.seenMessageIds, ...fresh.map((item) => item.messageId)]),
      ].slice(-3000);
    });
    return true;
  }

  private launch(settings: FeishuSettingsValues): void {
    let invocation;
    try {
      invocation = resolveLarkInvocation(settings.larkCliPath);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.updateState({
        status: "error",
        message: `无法启动机器人事件监听：${detail.slice(0, 200)}`,
      });
      return;
    }

    const args = [...invocation.prefixArgs];
    const profile = settings.larkProfile.trim();
    if (profile) args.push("--profile", profile);
    args.push("event", "consume", "im.message.receive_v1", "--as", "bot");

    const spawnProc = this.deps.spawnFn ?? spawn;
    this.updateState({
      status: "connecting",
      message: "正在连接飞书机器人事件流（im.message.receive_v1）…",
    });

    const child = spawnProc(invocation.command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.stdoutBuffer = "";

    let lastStderr = "";

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.stdoutBuffer += chunk;
      const lines = this.stdoutBuffer.split(/\r?\n/);
      this.stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) {
          void this.handleEventLine(line).catch((error) =>
            this.deps.log("处理机器人消息事件失败", error),
          );
        }
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      const text = chunk.trim();
      if (!text) return;
      lastStderr = text.slice(-400);
      if (text.includes("[event] ready")) {
        this.retryAttempt = 0;
        this.updateState({
          status: "ready",
          message: "机器人事件推送已在线（0 API 额度）",
        });
      }
    });

    child.on("error", (error) => {
      if (this.child !== child) return;
      this.child = null;
      this.deps.log("机器人事件监听进程启动失败", error);
      this.updateState({
        status: "error",
        message: `机器人事件监听启动失败：${error.message.slice(0, 200)}`,
      });
      this.scheduleReconnect();
    });

    child.on("close", (code) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.stopped) return;
      const detail = lastStderr ? `：${lastStderr.slice(0, 180)}` : "";
      this.updateState({
        status: "error",
        message: `机器人事件监听已断开（退出码 ${code ?? "null"}）${detail}`,
      });
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay =
      RECONNECT_DELAYS_MS[Math.min(this.retryAttempt, RECONNECT_DELAYS_MS.length - 1)];
    this.retryAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.sync();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private stopChild(): void {
    const child = this.child;
    if (!child) return;
    this.child = null;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  private updateState(patch: Partial<BotEventState>): void {
    this.state = { ...this.state, ...patch };
    try {
      this.deps.onStateChange?.();
    } catch {
      // ignore
    }
  }
}
