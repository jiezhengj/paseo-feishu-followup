import type { FeishuSettingsValues } from "../shared/settings.ts";
import type { FeishuFollowup, RawLarkMessage } from "../shared/types.ts";
import { isQuotaExceededError, type LarkClient } from "./lark-client.ts";
import { isBotMessage } from "./inbox-engine.ts";
import {
  isConversationalMessage,
  isIgnoredSender,
  parseIgnoredSenderIds,
} from "./message-filter.ts";
import { isQuietHours } from "./quiet-hours.ts";
import type { FeishuStore } from "./store.ts";

const QUOTA_BACKOFF_MS = 30 * 60 * 1000;

/**
 * Gentle backoff per follow-up: stays at the configured base interval for the
 * first hour after sending or receiving a reply, then widens to at most 2
 * minutes (1–6 hours idle) and caps at 3 minutes beyond 6 hours, so a
 * long-lived follow-up stays responsive instead of dropping to 10/20 minutes.
 */
export function resolveFollowupIntervalMs(
  followup: Pick<FeishuFollowup, "createdAt" | "lastReplyAt">,
  baseSeconds: number,
  now: number,
): number {
  const base = Math.max(15, baseSeconds);
  const anchor = followup.lastReplyAt ?? followup.createdAt;
  const idleMs = Number.isFinite(anchor) && anchor > 0 ? Math.max(0, now - anchor) : 0;
  const idleMinutes = idleMs / 60_000;
  if (idleMinutes >= 360) return Math.max(base, 180) * 1000;
  if (idleMinutes >= 60) return Math.max(base, 120) * 1000;
  return base * 1000;
}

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
  ignoredSenderIds: ReadonlySet<string> = EMPTY_IGNORED_SENDERS,
  filterBots = false,
): RawLarkMessage[] {
  const known = new Set([...followup.baselineMessageIds, ...followup.seenMessageIds]);
  const own = myOpenId.trim();
  return messages.filter((message) => {
    if (message.messageId === "" || known.has(message.messageId)) return false;
    if (own !== "" && message.senderId === own) return false;
    if (!matchesFollowup(message, followup)) return false;
    if (!isConversationalMessage(message)) return false;
    // Bot/app replies are only filtered when explicitly enabled; keeping this
    // off allows following a direct chat with a bot or an app notification.
    if (filterBots && isBotMessage(message)) return false;
    if (isIgnoredSender(message, ignoredSenderIds)) return false;
    return true;
  });
}

const EMPTY_IGNORED_SENDERS: ReadonlySet<string> = new Set();

/**
 * Messages that selectNewReplies rejected only because of the unified
 * conversation/sender filters. Their ids are marked seen silently so the
 * overlapping poll window does not keep re-fetching them, without counting as
 * replies or waking the agent.
 */
export function selectSilentlyIgnoredReplies(
  messages: readonly RawLarkMessage[],
  followup: FeishuFollowup,
  myOpenId: string,
  ignoredSenderIds: ReadonlySet<string> = EMPTY_IGNORED_SENDERS,
  filterBots = false,
): RawLarkMessage[] {
  const known = new Set([...followup.baselineMessageIds, ...followup.seenMessageIds]);
  const own = myOpenId.trim();
  return messages.filter((message) => {
    if (message.messageId === "" || known.has(message.messageId)) return false;
    if (own !== "" && message.senderId === own) return false;
    if (!matchesFollowup(message, followup)) return false;
    return (
      !isConversationalMessage(message) ||
      (filterBots && isBotMessage(message)) ||
      isIgnoredSender(message, ignoredSenderIds)
    );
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

function parseLarkTimestamp(value: string): number {
  const trimmed = value.trim();
  if (!trimmed) return Number.POSITIVE_INFINITY;
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    // 10-digit values are epoch seconds, 13-digit values are epoch milliseconds.
    return trimmed.length <= 10 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(trimmed.includes(" ") ? trimmed.replace(" ", "T") : trimmed);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/**
 * Orders messages oldest-first (supplied pages are often newest-first), so a
 * merged wake-up reads in the natural order: earlier message on top.
 */
export function sortMessagesChronologically(
  messages: readonly RawLarkMessage[],
): RawLarkMessage[] {
  return messages
    .map((message, index) => ({
      message,
      index,
      time: parseLarkTimestamp(message.createTime),
      position:
        typeof message.position === "number" &&
        Number.isFinite(message.position) &&
        message.position >= 0
          ? message.position
          : undefined,
    }))
    .sort((left, right) => {
      if (
        left.message.chatId !== "" &&
        left.message.chatId === right.message.chatId &&
        left.position !== undefined &&
        right.position !== undefined
      ) {
        return left.position - right.position;
      }
      if (left.time !== right.time) return left.time - right.time;
      if (left.position !== undefined && right.position !== undefined) {
        return left.position - right.position;
      }
      return left.index - right.index;
    })
    .map((entry) => entry.message);
}

export function buildReplyWakeText(
  followup: FeishuFollowup,
  replies: readonly RawLarkMessage[],
  now: number,
): string {
  const where = followup.chatName || followup.chatId;
  const threadNote = followup.threadId ? `，thread_id: ${followup.threadId}` : "";
  const ordered = sortMessagesChronologically(replies);
  const preview = ordered
    .slice(0, 20)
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
  const extra = ordered.length > 20 ? `\n- 另有 ${ordered.length - 20} 条新回复` : "";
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
  /**
   * True when the bot event stream is connected and delivering events. Only
   * then may poll-based scanning skip bot-backed follow-ups; when the stream is
   * offline or errored, polling automatically takes over as a fallback.
   */
  isBotEventsReady?: () => boolean;
}

/**
 * Watches follow-ups. A tick only runs when the feature is enabled and at least
 * one follow-up is active, so an unused plugin makes no lark-cli calls.
 */
export class FollowupEngine {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private stopped = false;
  private readonly lastCheckedByGroup = new Map<string, number>();
  private quotaBackoffUntil = 0;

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
      const now = this.now();
      if (this.quotaBackoffUntil > now) {
        this.schedule(this.quotaBackoffUntil - now);
        return;
      }
      const nextDelayMs = this.computeNextDelayMs(active, settings.followupPollIntervalSeconds, now);
      this.schedule(nextDelayMs);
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

  private computeNextDelayMs(
    active: readonly FeishuFollowup[],
    baseSeconds: number,
    now: number,
  ): number {
    // Only poll-based follow-ups need frequent wakes; bot-backed ones are skipped
    // only while the bot event stream is healthy, and fall back to polling otherwise.
    const eventsReady = this.deps.isBotEventsReady?.() === true;
    const pollable = active.filter((item) => !item.botBacked || !eventsReady);
    if (pollable.length === 0) {
      return Math.max(1000, Math.max(baseSeconds, 600) * 1000);
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const followup of pollable) {
      const key = `${followup.chatId}\u0000${followup.threadId}`;
      const intervalMs = resolveFollowupIntervalMs(followup, baseSeconds, now);
      const lastChecked = this.lastCheckedByGroup.get(key) ?? 0;
      const remaining = lastChecked > 0 ? Math.max(1000, lastChecked + intervalMs - now) : intervalMs;
      if (remaining < earliest) earliest = remaining;
    }
    return Number.isFinite(earliest) ? earliest : Math.max(1000, baseSeconds * 1000);
  }

  /** One scan. Exposed so tests and the manual refresh action can drive it directly. */
  async pollOnce(options: { force?: boolean } = {}): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.deps.store.load();
      const settings = await this.deps.getSettings();
      const state = this.deps.store.snapshot();
      const active = state.followups.filter((item) => item.status === "active");
      if (!shouldPollFollowups(settings, active.length)) return;
      if (
        !options.force &&
        settings.quietHoursEnabled &&
        settings.quietHoursPauseFollowup &&
        isQuietHours(this.now(), settings.quietHoursStart, settings.quietHoursEnd)
      ) {
        return;
      }

      const now = this.now();
      if (!options.force && this.quotaBackoffUntil > now) return;
      if (options.force) this.quotaBackoffUntil = 0;

      const client = this.deps.getClient(settings);
      const myOpenId = await this.resolveOpenId(client, settings, state.meta.myOpenId);
      const ignoredSenderIds = parseIgnoredSenderIds(settings.ignoredSenderIds);

      await this.handleTimeouts(client, settings, now);

      const remaining = this.deps.store
        .snapshot()
        .followups.filter((item) => item.status === "active");
      if (remaining.length === 0) return;

      const eventsReady = this.deps.isBotEventsReady?.() === true;
      const byChat = new Map<
        string,
        { key: string; chatId: string; threadId: string; items: FeishuFollowup[]; intervalMs: number }
      >();
      for (const followup of remaining) {
        // Bot-backed group/thread follow-ups are delivered in real time by BotEventEngine (0 API calls)
        // only while that stream is ready; when it is offline, polling takes over as the fallback.
        if (followup.botBacked && eventsReady) continue;
        const key = `${followup.chatId}\u0000${followup.threadId}`;
        const itemInterval = resolveFollowupIntervalMs(
          followup,
          settings.followupPollIntervalSeconds,
          now,
        );
        const group = byChat.get(key) ?? {
          key,
          chatId: followup.chatId,
          threadId: followup.threadId,
          items: [],
          intervalMs: itemInterval,
        };
        group.items.push(followup);
        group.intervalMs = Math.min(group.intervalMs, itemInterval);
        byChat.set(key, group);
      }

      const maxChats = this.deps.maxChatsPerTick ?? 10;
      const dueGroups: Array<{
        key: string;
        chatId: string;
        threadId: string;
        items: FeishuFollowup[];
        intervalMs: number;
      }> = [];
      for (const group of byChat.values()) {
        if (dueGroups.length >= maxChats) break;
        const lastChecked = this.lastCheckedByGroup.get(group.key) ?? 0;
        if (!options.force && lastChecked > 0 && now - lastChecked < group.intervalMs) {
          continue;
        }
        dueGroups.push(group);
      }

      const threadGroups = dueGroups.filter((group) => group.threadId !== "");
      const chatGroups = dueGroups.filter((group) => group.threadId === "");

      // Batch-probe multiple non-thread chats with 1 search call when available.
      let handledChatGroups = false;
      if (chatGroups.length >= 2 && typeof client.searchMessageIds === "function") {
        handledChatGroups = await this.pollChatGroupsBatch(
          client,
          chatGroups,
          myOpenId,
          now,
          ignoredSenderIds,
          settings.followupFilterBots,
        );
      }

      if (!handledChatGroups) {
        for (const group of chatGroups) {
          if (this.quotaBackoffUntil > now) break;
          await this.pollSingleGroup(
            client,
            group,
            myOpenId,
            now,
            ignoredSenderIds,
            settings.followupFilterBots,
          );
        }
      }

      for (const group of threadGroups) {
        if (this.quotaBackoffUntil > now) break;
        await this.pollSingleGroup(
          client,
          group,
          myOpenId,
          now,
          ignoredSenderIds,
          settings.followupFilterBots,
        );
      }

      await this.handleLifecycleStops(settings, now);

      await this.deps.store.update((draft) => {
        draft.cursors.followup = now;
      });
    } finally {
      this.polling = false;
    }
  }

  private async pollChatGroupsBatch(
    client: LarkClient,
    groups: ReadonlyArray<{
      key: string;
      chatId: string;
      threadId: string;
      items: FeishuFollowup[];
    }>,
    myOpenId: string,
    now: number,
    ignoredSenderIds: ReadonlySet<string>,
    filterBots = false,
  ): Promise<boolean> {
    const known = new Set<string>();
    let minSince = now;
    for (const group of groups) {
      for (const item of group.items) {
        for (const id of item.baselineMessageIds) known.add(id);
        for (const id of item.seenMessageIds) known.add(id);
        const anchor = item.lastReplyAt ?? item.createdAt;
        if (anchor > 0 && anchor < minSince) minSince = anchor;
      }
    }
    const startTime = Math.max(minSince - 2 * 60 * 1000, now - 7 * 24 * 60 * 60 * 1000);
    let ids: string[];
    try {
      ids = await client.searchMessageIds!({
        chatIds: groups.map((group) => group.chatId),
        startTime,
        endTime: now,
        pageSize: 50,
        excludeBotSender: filterBots,
      });
    } catch (error) {
      if (isQuotaExceededError(error)) {
        this.quotaBackoffUntil = now + QUOTA_BACKOFF_MS;
        this.deps.log("批量探测跟进消息失败（飞书企业本月 API 额度已耗尽，跟进暂停 30 分钟）", error);
        return true;
      }
      this.deps.log("批量探测跟进消息失败，回退逐会话拉取", error);
      return false;
    }

    for (const group of groups) this.lastCheckedByGroup.set(group.key, now);
    const freshIds = ids.filter((id) => id && !known.has(id));
    if (freshIds.length === 0) return true;

    let fetched: RawLarkMessage[];
    try {
      fetched = await client.getMessages(freshIds);
    } catch (error) {
      if (isQuotaExceededError(error)) {
        this.quotaBackoffUntil = now + QUOTA_BACKOFF_MS;
        this.deps.log("批量拉取跟进新回复失败（飞书企业本月 API 额度已耗尽，跟进暂停 30 分钟）", error);
        return true;
      }
      this.deps.log("批量拉取跟进新回复失败，回退逐会话拉取", error);
      return false;
    }

    const byChatId = new Map<string, RawLarkMessage[]>();
    for (const message of fetched) {
      if (!message.chatId) continue;
      const list = byChatId.get(message.chatId) ?? [];
      list.push(message);
      byChatId.set(message.chatId, list);
    }

    for (const group of groups) {
      const messages = byChatId.get(group.chatId) ?? [];
      if (messages.length === 0) continue;
      await this.deliverGroupReplies(
        group.items,
        messages,
        myOpenId,
        now,
        ignoredSenderIds,
        filterBots,
      );
    }
    return true;
  }

  private async pollSingleGroup(
    client: LarkClient,
    group: { key: string; chatId: string; threadId: string; items: FeishuFollowup[] },
    myOpenId: string,
    now: number,
    ignoredSenderIds: ReadonlySet<string>,
    filterBots = false,
  ): Promise<void> {
    const { key, chatId, threadId, items } = group;
    let minAnchor = now;
    for (const item of items) {
      const anchor = item.lastReplyAt ?? item.createdAt;
      if (anchor > 0 && anchor < minAnchor) minAnchor = anchor;
    }
    const startTime = Math.max(minAnchor - 2 * 60 * 1000, now - 7 * 24 * 60 * 60 * 1000);
    let messages: RawLarkMessage[];
    try {
      messages = threadId
        ? await client.listThreadMessages({ threadId, chatId, pageSize: 20, order: "desc" })
        : await client.listChatMessages({ chatId, pageSize: 20, order: "desc", startTime });
    } catch (error) {
      if (isQuotaExceededError(error)) {
        this.quotaBackoffUntil = now + QUOTA_BACKOFF_MS;
        this.deps.log(`拉取会话 ${chatId} 消息失败（飞书企业本月 API 额度已耗尽，跟进暂停 30 分钟）`, error);
        return;
      }
      this.deps.log(`拉取会话 ${chatId} 消息失败`, error);
      return;
    }
    this.lastCheckedByGroup.set(key, now);
    await this.deliverGroupReplies(items, messages, myOpenId, now, ignoredSenderIds, filterBots);
  }

  private async deliverGroupReplies(
    items: readonly FeishuFollowup[],
    messages: readonly RawLarkMessage[],
    myOpenId: string,
    now: number,
    ignoredSenderIds: ReadonlySet<string> = EMPTY_IGNORED_SENDERS,
    filterBots = false,
  ): Promise<void> {
    for (const followup of items) {
      const latest = this.deps.store
        .snapshot()
        .followups.find((entry) => entry.id === followup.id);
      if (!latest || latest.status !== "active") continue;
      const silentIds = selectSilentlyIgnoredReplies(
        messages,
        latest,
        myOpenId,
        ignoredSenderIds,
        filterBots,
      ).map((message) => message.messageId);
      const replies = sortMessagesChronologically(
        selectNewReplies(messages, latest, myOpenId, ignoredSenderIds, filterBots),
      );
      if (silentIds.length > 0) await this.markSilentlySeen(latest.id, silentIds);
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

  /** Records filtered message ids on the follow-up without counting or waking. */
  private async markSilentlySeen(followupId: string, ids: readonly string[]): Promise<void> {
    await this.deps.store.update((draft) => {
      const target = draft.followups.find((item) => item.id === followupId);
      if (target) {
        target.seenMessageIds = [...new Set([...target.seenMessageIds, ...ids])].slice(-200);
      }
    });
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
