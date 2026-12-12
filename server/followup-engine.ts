import type { FeishuSettingsValues } from "../shared/settings.ts";
import type { FeishuFollowup, RawLarkMessage } from "../shared/types.ts";
import type { LarkClient } from "./lark-client.ts";
import { isQuietHours } from "./quiet-hours.ts";
import type { FeishuStore } from "./store.ts";

/** Whether a follow-up scan is worth scheduling at all. Zero active follow-ups means zero requests. */
export function shouldPollFollowups(settings: FeishuSettingsValues, activeCount: number): boolean {
  if (!settings.followupEnabled) return false;
  return activeCount > 0;
}

export function isOwnMessage(message: RawLarkMessage, myOpenId: string): boolean {
  const openId = myOpenId.trim();
  return openId !== "" && message.senderId === openId;
}

export function matchesFollowup(message: RawLarkMessage, followup: FeishuFollowup): boolean {
  if (followup.threadId && message.threadId !== followup.threadId) return false;
  return true;
}

export function selectNewReplies(
  messages: readonly RawLarkMessage[],
  followup: FeishuFollowup,
  myOpenId: string,
): RawLarkMessage[] {
  const known = new Set([...followup.baselineMessageIds, ...followup.seenMessageIds]);
  const own = myOpenId.trim();
  return messages.filter((message) => {
    if (message.deleted) return false;
    // Follow-ups wake a session for real people only: an auto-created follow-up
    // on a bot chat would otherwise wake itself on every bot reply.
    if (message.isBot) return false;
    if (message.messageId === "" || known.has(message.messageId)) return false;
    if (own !== "" && message.senderId === own) return false;
    return matchesFollowup(message, followup);
  });
}

export function isFollowupTimedOut(
  followup: FeishuFollowup,
  now: number,
  timeoutHours: number,
  enabled: boolean,
): boolean {
  if (!enabled) return false;
  if (followup.status !== "active") return false;
  if (followup.timeoutNotifiedAt !== null) return false;
  const since = followup.lastReplyAt ?? followup.createdAt;
  if (!Number.isFinite(since) || since <= 0) return false;
  return now - since >= timeoutHours * 60 * 60 * 1000;
}

export function formatAge(from: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - from) / 60_000));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} 小时`;
  return `${Math.round(hours / 24)} 天`;
}

const HOUR_MS = 60 * 60 * 1000;

/** Has the conversation gone quiet for longer than the idle window? */
export function isFollowupIdle(
  followup: FeishuFollowup,
  now: number,
  idleHours: number,
  enabled: boolean,
): boolean {
  if (!enabled) return false;
  if (followup.status !== "active") return false;
  if (followup.lastReplyAt === null) return false;
  if (!Number.isFinite(followup.lastReplyAt) || followup.lastReplyAt <= 0) return false;
  return now - followup.lastReplyAt >= idleHours * HOUR_MS;
}

/** Has this follow-up already woken its agent as often as the limit allows? */
export function isFollowupOverReplyLimit(
  followup: FeishuFollowup,
  maxReplies: number,
  enabled: boolean,
): boolean {
  if (!enabled) return false;
  if (followup.status !== "active") return false;
  return followup.replyCount >= maxReplies;
}

export function buildReplyWakeText(
  followup: FeishuFollowup,
  replies: readonly RawLarkMessage[],
  now: number,
): string {
  const where = followup.chatName || followup.chatId;
  const threadNote = followup.threadId ? `，thread_id: ${followup.threadId}` : "";
  const preview = replies
    .slice(0, 5)
    .map((reply) => {
      const sender = reply.senderName || reply.senderId || "未知成员";
      const trimmed = reply.content.trim();
      const body =
        trimmed.length > 6000
          ? `${trimmed.slice(0, 6000)}…（正文过长已截断，请按 message_id 拉取全文）`
          : trimmed || "（没有文本内容）";
      const meta = [
        `message_id: ${reply.messageId}`,
        reply.threadId ? `thread_id: ${reply.threadId}` : "",
      ]
        .filter(Boolean)
        .join("，");
      return `- ${sender}（${meta}）：\n${body}`;
    })
    .join("\n\n");
  const extra = replies.length > 5 ? `\n- 另有 ${replies.length - 5} 条新回复` : "";
  return [
    `飞书跟进「${followup.label}」在「${where}」（chat_id: ${followup.chatId}${threadNote}）收到 ${replies.length} 条新回复（跟进已持续 ${formatAge(followup.createdAt, now)}）。`,
    `当前跟进目标：${followup.label}。等待的是这个对话围绕该目标的后续答复。`,
    preview + extra,
    "如需要继续回复，可直接通过官方 lark-cli 回复该对话（回复开头请注明 AI 分身身份，如「我是某某的 AI 分身」）并在本会话简短汇报；如对方回复已达成该目标或对话已自然收尾，向用户汇总后请调用 close_feishu_followup 结束本次跟进；如仍需继续等待后续答复，保持跟进开启即可。",
    "提醒：自动跟进要等你这一轮结束才补建；发送后需要立刻被回复唤醒，就自己调用 watch_feishu_followup（幂等，不会重复建）。",
  ].join("\n\n");
}

export function buildTimeoutWakeText(followup: FeishuFollowup, timeoutHours: number): string {
  const where = followup.chatName || followup.chatId;
  return [
    `飞书跟进「${followup.label}」在「${where}」已经 ${timeoutHours} 小时没有收到新回复。`,
    "这可能意味着对方还在处理，也可能被遗漏。请决定是否催办、换个方式联系，或者直接关闭这个跟进。",
  ].join("\n\n");
}

export function buildIdleCloseText(followup: FeishuFollowup, idleHours: number): string {
  const where = followup.chatName || followup.chatId;
  return [
    `飞书跟进「${followup.label}」在「${where}」已经连续 ${idleHours} 小时没有新回复，看起来这段对话已经自然收尾。`,
    "本次跟进已自动结束，历史记录仍然保留。如果之后还需要继续等待，可以在飞书面板的历史记录里点击「恢复跟进」。",
  ].join("\n\n");
}

export function buildMaxRepliesCloseText(followup: FeishuFollowup, maxReplies: number): string {
  const where = followup.chatName || followup.chatId;
  return [
    `飞书跟进「${followup.label}」在「${where}」已经累计唤醒 ${maxReplies} 次，达到设定的轮次上限，本次跟进已自动结束。`,
    "如果这段对话还需要继续等待，可以在飞书面板的历史记录里点击「恢复跟进」，计数器会重新开始。",
  ].join("\n\n");
}

export interface FollowupEngineDeps {
  store: FeishuStore;
  getSettings: () => Promise<FeishuSettingsValues>;
  getClient: (settings: FeishuSettingsValues) => LarkClient;
  wake: (agentId: string, text: string) => Promise<unknown>;
  log: (message: string, error?: unknown) => void;
  now?: () => number;
  maxChatsPerTick?: number;
}

/**
 * Watches follow-ups. A tick only runs when the feature is enabled and at least
 * one follow-up is active, so an unused plugin makes no lark-cli calls.
 */
export class FollowupEngine {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private stopped = false;

  private readonly deps: FollowupEngineDeps;

  constructor(deps: FollowupEngineDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  isScheduled(): boolean {
    return this.timer !== null;
  }

  start(): void {
    this.stopped = false;
    void this.sync();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Re-reads settings and decides whether a timer should exist. */
  async sync(): Promise<void> {
    this.clearTimer();
    if (this.stopped) return;
    try {
      await this.deps.store.load();
      const settings = await this.deps.getSettings();
      const active = this.deps.store.snapshot().followups.filter((item) => item.status === "active");
      if (!shouldPollFollowups(settings, active.length)) return;
      this.schedule(settings.followupPollIntervalSeconds * 1000);
    } catch (error) {
      this.deps.log("读取跟进配置失败", error);
    }
  }

  private schedule(delayMs: number): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pollOnce()
        .catch((error) => this.deps.log("跟进轮询失败", error))
        .finally(() => {
          void this.sync();
        });
    }, Math.max(1000, delayMs));
    this.timer.unref?.();
  }

  /** One scan. Exposed so tests and the manual refresh action can drive it directly. */
  async pollOnce(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.deps.store.load();
      const settings = await this.deps.getSettings();
      const state = this.deps.store.snapshot();
      const active = state.followups.filter((item) => item.status === "active");
      if (!shouldPollFollowups(settings, active.length)) return;
      if (
        settings.quietHoursEnabled &&
        settings.quietHoursPauseFollowup &&
        isQuietHours(this.now(), settings.quietHoursStart, settings.quietHoursEnd)
      ) {
        return;
      }

      const now = this.now();
      const client = this.deps.getClient(settings);
      const myOpenId = await this.resolveOpenId(client, settings, state.meta.myOpenId);

      await this.handleTimeouts(client, settings, now);

      const remaining = this.deps.store
        .snapshot()
        .followups.filter((item) => item.status === "active");
      if (remaining.length === 0) return;

      const byChat = new Map<string, { chatId: string; threadId: string; items: FeishuFollowup[] }>();
      for (const followup of remaining) {
        const key = `${followup.chatId}\u0000${followup.threadId}`;
        const group = byChat.get(key) ?? {
          chatId: followup.chatId,
          threadId: followup.threadId,
          items: [],
        };
        group.items.push(followup);
        byChat.set(key, group);
      }

      const maxChats = this.deps.maxChatsPerTick ?? 10;
      let checked = 0;
      for (const group of byChat.values()) {
        if (checked >= maxChats) break;
        checked += 1;
        const { chatId, threadId, items } = group;
        let messages: RawLarkMessage[];
        try {
          messages = threadId
            ? await client.listThreadMessages({ threadId, chatId, pageSize: 50, order: "desc" })
            : await client.listChatMessages({ chatId, pageSize: 50, order: "desc" });
        } catch (error) {
          this.deps.log(`拉取会话 ${chatId} 消息失败`, error);
          continue;
        }

        for (const followup of items) {
          const latest = this.deps.store
            .snapshot()
            .followups.find((entry) => entry.id === followup.id);
          if (!latest || latest.status !== "active") continue;
          const replies = selectNewReplies(messages, latest, myOpenId);
          if (replies.length === 0) continue;
          try {
            await this.deps.wake(latest.targetAgentId, buildReplyWakeText(latest, replies, now));
          } catch (error) {
            this.deps.log(`唤醒会话 ${latest.targetAgentId} 失败`, error);
            continue;
          }
          await this.markReplies(latest.id, replies, now);
        }
      }

      await this.handleLifecycleStops(settings, now);

      await this.deps.store.update((draft) => {
        draft.cursors.followup = now;
      });
    } finally {
      this.polling = false;
    }
  }

  private async resolveOpenId(
    client: LarkClient,
    settings: FeishuSettingsValues,
    cached: string,
  ): Promise<string> {
    if (cached.trim()) return cached.trim();
    try {
      const identity = await client.whoami();
      const openId = identity.openId.trim();
      if (openId) {
        await this.deps.store.update((draft) => {
          draft.meta.myOpenId = openId;
          draft.meta.myName = identity.userName;
        });
      }
      return openId;
    } catch (error) {
      this.deps.log(`读取飞书身份失败（profile=${settings.larkProfile || "默认"}）`, error);
      return "";
    }
  }

  private async handleTimeouts(
    client: LarkClient,
    settings: FeishuSettingsValues,
    now: number,
  ): Promise<void> {
    void client;
    const candidates = this.deps.store
      .snapshot()
      .followups.filter((item) =>
        isFollowupTimedOut(item, now, settings.followupTimeoutHours, settings.followupTimeoutEnabled),
      );

    for (const followup of candidates) {
      try {
        await this.deps.wake(
          followup.targetAgentId,
          buildTimeoutWakeText(followup, settings.followupTimeoutHours),
        );
      } catch (error) {
        this.deps.log(`发送跟进超时提醒失败：${followup.id}`, error);
        continue;
      }
      await this.deps.store.update((draft) => {
        const target = draft.followups.find((item) => item.id === followup.id);
        if (!target) return;
        target.status = "timed_out";
        target.timeoutNotifiedAt = now;
        target.updatedAt = now;
      });
    }
  }

  /**
   * Two graceful stops: a conversation that went quiet after replying, and a
   * follow-up that already woke its agent as often as the limit allows. Both
   * notify the agent once and keep the record in history.
   */
  private async handleLifecycleStops(
    settings: FeishuSettingsValues,
    now: number,
  ): Promise<void> {
    const candidates = this.deps.store
      .snapshot()
      .followups.filter(
        (item) =>
          isFollowupIdle(
            item,
            now,
            settings.followupIdleCloseHours,
            settings.followupIdleCloseEnabled,
          ) ||
          isFollowupOverReplyLimit(
            item,
            settings.followupMaxReplies,
            settings.followupMaxRepliesEnabled,
          ),
      );

    for (const followup of candidates) {
      const idle = isFollowupIdle(
        followup,
        now,
        settings.followupIdleCloseHours,
        settings.followupIdleCloseEnabled,
      );
      const text = idle
        ? buildIdleCloseText(followup, settings.followupIdleCloseHours)
        : buildMaxRepliesCloseText(followup, settings.followupMaxReplies);
      try {
        await this.deps.wake(followup.targetAgentId, text);
      } catch (error) {
        this.deps.log(`发送跟进收尾提醒失败：${followup.id}`, error);
        continue;
      }
      await this.deps.store.update((draft) => {
        const target = draft.followups.find((item) => item.id === followup.id);
        if (!target || target.status !== "active") return;
        target.status = "closed";
        target.closedAt = now;
        target.updatedAt = now;
      });
    }
  }

  private async markReplies(
    followupId: string,
    replies: readonly RawLarkMessage[],
    now: number,
  ): Promise<void> {
    const ids = replies.map((reply) => reply.messageId);
    await this.deps.store.update((draft) => {
      const target = draft.followups.find((item) => item.id === followupId);
      if (target) {
        target.seenMessageIds = [...new Set([...target.seenMessageIds, ...ids])].slice(-200);
        target.replyCount += replies.length;
        target.lastReplyAt = now;
        target.updatedAt = now;
      }
      draft.seenMessageIds = [...new Set([...draft.seenMessageIds, ...ids])].slice(-3000);
    });
  }
}
