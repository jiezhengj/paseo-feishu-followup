import type { FeishuSettingsValues } from "../shared/settings.ts";
import type { GroupBinding, InboxItem, RawLarkMessage } from "../shared/types.ts";
import type { LarkClient, SearchMessagesInput } from "./lark-client.ts";
import { isQuietHours } from "./quiet-hours.ts";
import { pruneMutedChats } from "./store.ts";
import type { FeishuStore } from "./store.ts";

export function isBotMessage(message: RawLarkMessage): boolean {
  if (message.isBot) return true;
  const kind = message.senderType.toLowerCase();
  return kind.includes("bot") || kind.includes("app");
}

export type InboxPriority = InboxItem["priority"];

const PRIORITY_RANK: Record<InboxPriority, number> = { high: 3, medium: 2, low: 1 };

/** `true` unless the engine explicitly classified this as plain group traffic. */
export function isMentionMessage(message: RawLarkMessage): boolean {
  return message.mentionedMe !== false;
}

/** Three tiers: direct messages, group mentions, then unmentioned group traffic. */
export function inboxPriorityFor(message: RawLarkMessage): InboxPriority {
  if (message.chatType === "p2p") return "high";
  if (message.chatType === "group" && !isMentionMessage(message)) return "low";
  return "medium";
}

/** Splits a comma or newline separated allowlist into tokens, dropping empties. */
export function parseGroupAllowlist(value: string): string[] {
  return value
    .split(/[,，\n\r]+/)
    .map((token) => token.trim())
    .filter((token) => token !== "");
}

/** An empty allowlist keeps every group; otherwise chat id or chat name must match. */
export function matchesGroupAllowlist(
  message: RawLarkMessage,
  tokens: readonly string[],
): boolean {
  if (tokens.length === 0) return true;
  const chatName = message.chatName.toLowerCase();
  return tokens.some((token) => {
    if (message.chatId !== "" && message.chatId === token) return true;
    return chatName !== "" && chatName.includes(token.toLowerCase());
  });
}

export function toInboxItem(message: RawLarkMessage, now: number): InboxItem {
  return {
    messageId: message.messageId,
    chatId: message.chatId,
    chatName: message.chatName,
    chatType: message.chatType,
    threadId: message.threadId ?? "",
    senderId: message.senderId,
    senderName: message.senderName,
    content: message.content,
    createTime: message.createTime,
    appLink: message.appLink ?? "",
    seenAt: now,
    priority: inboxPriorityFor(message),
    status: "new",
    isMention: message.chatType === "group" && isMentionMessage(message),
    dispatchedAt: null,
    dispatchedAgentId: "",
    triagedAt: null,
  };
}

/** The groups that need an extra direct pull because a binding watches every message. */
export function bindingPullChatIds(
  bindings: readonly GroupBinding[],
  mutedChatIds: ReadonlySet<string>,
): string[] {
  const ids = new Set<string>();
  for (const binding of bindings) {
    if (!binding.enabled || !binding.triggerOnAllMessages) continue;
    if (binding.chatId === "" || mutedChatIds.has(binding.chatId)) continue;
    ids.add(binding.chatId);
  }
  return [...ids];
}

/** A binding only answers mentions, only answers all traffic, or both. */
export function bindingShouldTrigger(binding: GroupBinding, item: InboxItem): boolean {
  if (!binding.enabled || binding.targetAgentId.trim() === "") return false;
  if (item.chatType !== "group" || item.chatId !== binding.chatId) return false;
  return item.isMention ? binding.triggerOnMention : binding.triggerOnAllMessages;
}

/** Prompt sent to the bound session, including the exact ids an agent may act on. */
export function buildBindingWakePrompt(item: InboxItem, binding: GroupBinding): string {
  const sender = item.senderName || item.senderId || "未知成员";
  const trimmed = item.content.trim();
  const body =
    trimmed.length > 6000
      ? `${trimmed.slice(0, 6000)}…（正文过长已截断，请按 message_id 拉取全文）`
      : trimmed || "（没有文本内容）";
  const threadLine = item.threadId ? `话题 thread_id：${item.threadId}` : "";
  const link = item.appLink ? `飞书直达链接：${item.appLink}` : "飞书直达链接：无";
  const instruction =
    binding.replyMode === "agent_can_reply"
      ? "该群已授权自动跟进回复，你可以评估后直接通过 `lark-cli` 回复，并在本会话向用户汇报已发内容。回复后若要立刻被这条消息的后续回复唤醒，就调用 watch_feishu_followup（幂等）：chatId 用本群，threadId 用这条消息的话题；插件自带的自动跟进要等本轮结束才补建，本轮中途查不到属于正常。"
      : "请先拟定回复草稿给用户确认，不要直接向飞书发送。";
  return [
    `飞书群「${binding.chatName || item.chatName || item.chatId}」有新消息，这个群已经和当前会话长期绑定。`,
    `群 chat_id：${item.chatId}`,
    `消息 message_id：${item.messageId}`,
    ...(threadLine ? [threadLine] : []),
    link,
    `发送人：${sender}`,
    "",
    body,
    "",
    instruction,
  ].join("\n");
}

export interface InboxCandidateOptions {
  myOpenId: string;
  includeP2p: boolean;
  includeMentions: boolean;
  /** Plain group traffic that does not mention me. */
  includeGroupMessages?: boolean;
  /** Empty means no restriction; tokens match chat id exactly or chat name loosely. */
  groupAllowlist?: readonly string[];
  filterBots: boolean;
  /** Message ids already shown in the inbox. */
  knownIds: ReadonlySet<string>;
  /** Message ids that an active follow-up already reports on. */
  consumedByFollowups: ReadonlySet<string>;
  /** Extra message ids to ignore, for example ones already seen this poll. */
  extraIds?: ReadonlySet<string>;
  /** Conversations the user muted; expired ones are removed before polling. */
  mutedChatIds?: ReadonlySet<string>;
  /** Bound groups whose plain traffic must pass even when the global toggle is off. */
  bindingChatIds?: ReadonlySet<string>;
}

export function selectInboxCandidates(
  messages: readonly RawLarkMessage[],
  options: InboxCandidateOptions,
): RawLarkMessage[] {
  const myOpenId = options.myOpenId.trim();
  const seen = new Set<string>();
  const chosen = new Map<string, RawLarkMessage>();
  const order: string[] = [];

  for (const message of messages) {
    if (message.messageId === "" || message.deleted) continue;
    if (seen.has(message.messageId)) {
      // The same message can arrive from both the mention and the plain group
      // search. Keep the higher tier instead of downgrading or duplicating it.
      const current = chosen.get(message.messageId);
      if (
        current &&
        PRIORITY_RANK[inboxPriorityFor(message)] > PRIORITY_RANK[inboxPriorityFor(current)]
      ) {
        chosen.set(message.messageId, message);
      }
      continue;
    }
    seen.add(message.messageId);
    if (options.mutedChatIds?.has(message.chatId)) continue;
    if (options.knownIds.has(message.messageId)) continue;
    if (options.consumedByFollowups.has(message.messageId)) continue;
    if (options.extraIds?.has(message.messageId)) continue;
    if (myOpenId !== "" && message.senderId === myOpenId) continue;
    if (options.filterBots && isBotMessage(message)) continue;

    if (message.chatType === "p2p") {
      if (!options.includeP2p) continue;
    } else if (isMentionMessage(message)) {
      if (!options.includeMentions) continue;
    } else {
      const bound = options.bindingChatIds?.has(message.chatId) === true;
      if (!options.includeGroupMessages && !bound) continue;
      if (!bound && !matchesGroupAllowlist(message, options.groupAllowlist ?? [])) continue;
    }

    chosen.set(message.messageId, message);
    order.push(message.messageId);
  }

  return order.map((id) => chosen.get(id)).filter((message): message is RawLarkMessage => !!message);
}

export interface InboxPollPlan {
  mode: "normal" | "catchup" | "skip";
  includeP2p: boolean;
  includeMentions: boolean;
  includeGroupMessages: boolean;
  /** Catch-up only: earliest message time to fetch. */
  since: number;
  /** Skip only: cursor value to persist so the gap is not replayed next time. */
  advanceCursorTo: number;
}

/**
 * Decides whether a poll is a normal tick, a startup catch-up after the daemon
 * was closed, or a skip because the user turned catch-up off.
 */
export function resolveInboxPollPlan(input: {
  now: number;
  lastPollAt: number;
  settings: FeishuSettingsValues;
  isStartup: boolean;
}): InboxPollPlan {
  const { now, lastPollAt, settings, isStartup } = input;
  const gap = now - lastPollAt;
  const threshold = Math.max(settings.inboxPollIntervalSeconds * 2, 300) * 1000;
  const offline = isStartup && lastPollAt > 0 && gap > threshold;

  if (offline && !settings.catchupOnStartupEnabled) {
    return {
      mode: "skip",
      includeP2p: false,
      includeMentions: false,
      includeGroupMessages: false,
      since: now,
      advanceCursorTo: now,
    };
  }

  if (offline) {
    return {
      mode: "catchup",
      includeP2p: settings.catchupIncludeP2p,
      includeMentions: settings.catchupIncludeMentions,
      includeGroupMessages: settings.catchupIncludeGroupMessages,
      since: Math.max(lastPollAt - 60_000, now - settings.catchupMaxHours * 3_600_000),
      advanceCursorTo: 0,
    };
  }

  return {
    mode: "normal",
    includeP2p: settings.inboxIncludeP2p,
    includeMentions: settings.inboxIncludeMentions,
    includeGroupMessages: settings.inboxIncludeGroupMessages,
    since: 0,
    advanceCursorTo: 0,
  };
}

export function buildTriagePrompt(items: readonly InboxItem[]): string {
  const lines = items.slice(0, 12).map((item, index) => {
    const sender = item.senderName || item.senderId || "未知成员";
    const body = item.content.replace(/\s+/g, " ").slice(0, 800);
    const priority = item.priority === "high" ? "高优" : "普通";
    return `${index + 1}. [${priority}] [${item.chatName || item.chatType}] ${sender}：${body}`;
  });
  return [
    "下面是我飞书收件箱里新到的消息。请帮我梳理：哪些需要我本人回复，哪些可以稍后处理，每一条给一句处理建议。不要替我在飞书里回复。",
    "",
    lines.join("\n"),
  ].join("\n");
}

export interface InboxEngineDeps {
  store: FeishuStore;
  getSettings: () => Promise<FeishuSettingsValues>;
  getClient: (settings: FeishuSettingsValues) => LarkClient;
  wake: (agentId: string, text: string) => Promise<unknown>;
  createAgent: (workspaceId: string, prompt: string) => Promise<{ agentId: string }>;
  /** Preferred triage path: picks profile or model from settings. */
  createTriageAgent?: (prompt: string) => Promise<{ agentId: string }>;
  log: (message: string, error?: unknown) => void;
  now?: () => number;
  /** Search window used on the very first run. */
  initialLookbackMs?: number;
  /** Overlap between polls so a delayed message is not lost. */
  overlapMs?: number;
}

/**
 * Passively collects direct messages and group mentions into a local inbox.
 * Polling stops entirely when the feature is off or while quiet hours are on.
 */
export class InboxEngine {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private stopped = false;
  /** True until the first poll of this process has run, which enables catch-up. */
  private startupPending = true;

  private readonly deps: InboxEngineDeps;

  constructor(deps: InboxEngineDeps) {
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

  async sync(): Promise<void> {
    this.clearTimer();
    if (this.stopped) return;
    try {
      await this.deps.store.load();
      const settings = await this.deps.getSettings();
      if (!settings.inboxEnabled) return;
      if (this.inQuietHours(settings)) return;
      this.schedule(settings.inboxPollIntervalSeconds * 1000);
    } catch (error) {
      this.deps.log("读取收件箱配置失败", error);
    }
  }

  private inQuietHours(settings: FeishuSettingsValues): boolean {
    if (!settings.quietHoursEnabled) return false;
    return isQuietHours(this.now(), settings.quietHoursStart, settings.quietHoursEnd);
  }

  private schedule(delayMs: number): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pollOnce()
        .catch((error) => this.deps.log("收件箱轮询失败", error))
        .finally(() => {
          void this.sync();
        });
    }, Math.max(1000, delayMs));
    this.timer.unref?.();
  }

  async pollOnce(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.deps.store.load();
      const settings = await this.deps.getSettings();
      if (!settings.inboxEnabled) return;
      if (this.inQuietHours(settings)) return;

      const now = this.now();
      const client = this.deps.getClient(settings);
      const state = this.deps.store.snapshot();
      const activeFollowups = state.followups.filter((item) => item.status === "active");
      // Expired mutes fall away on their own, so a 24 hour mute needs no cleanup job.
      const mutedChats = pruneMutedChats(state.mutedChats, now);
      if (mutedChats.length !== state.mutedChats.length) {
        await this.deps.store.update((draft) => {
          draft.mutedChats = mutedChats;
        });
      }
      const mutedChatIds = new Set(mutedChats.map((item) => item.chatId));
      const bindings = state.groupBindings;

      let myOpenId = state.meta.myOpenId.trim();
      if (myOpenId === "") {
        try {
          const identity = await client.whoami();
          myOpenId = identity.openId.trim();
          if (myOpenId) {
            await this.deps.store.update((draft) => {
              draft.meta.myOpenId = myOpenId;
              draft.meta.myName = identity.userName;
            });
          }
        } catch (error) {
          this.deps.log("读取飞书身份失败，收件箱无法区分自己发送的消息", error);
        }
      }

      const lastPollAt = state.cursors.inbox;
      const plan = resolveInboxPollPlan({
        now,
        lastPollAt,
        settings,
        isStartup: this.startupPending,
      });
      this.startupPending = false;

      if (plan.mode === "skip") {
        await this.deps.store.update((draft) => {
          draft.cursors.inbox = plan.advanceCursorTo;
        });
        return;
      }

      const overlap = this.deps.overlapMs ?? 10 * 60 * 1000;
      const initial = this.deps.initialLookbackMs ?? 2 * 60 * 60 * 1000;
      const cursor = lastPollAt > 0 ? lastPollAt : now - initial;
      const since =
        plan.mode === "catchup"
          ? plan.since
          : Math.max(cursor - overlap, now - 7 * 24 * 60 * 60 * 1000);

      const found: RawLarkMessage[] = [];
      if (plan.includeP2p) {
        const input: SearchMessagesInput = {
          chatType: "p2p",
          startTime: since,
          endTime: now,
          pageSize: 50,
        };
        found.push(...(await this.search(client, input)));
      }
      if (plan.includeMentions) {
        const input: SearchMessagesInput = {
          chatType: "group",
          isAtMe: true,
          startTime: since,
          endTime: now,
          pageSize: 50,
        };
        const mentions = await this.search(client, input);
        found.push(...mentions.map((message) => ({ ...message, mentionedMe: true })));
      }
      if (plan.includeGroupMessages) {
        const input: SearchMessagesInput = {
          chatType: "group",
          startTime: since,
          endTime: now,
          pageSize: 50,
        };
        const groupMessages = await this.search(client, input);
        found.push(...groupMessages.map((message) => ({ ...message, mentionedMe: false })));
      }

      // A bound group that watches all traffic needs a direct pull: the global
      // search only returns mentions, and the global toggle may well be off.
      const bindingChats = bindingPullChatIds(bindings, mutedChatIds).slice(0, 10);
      for (const chatId of bindingChats) {
        try {
          const messages = await client.listChatMessages({
            chatId,
            pageSize: 20,
            order: "desc",
            startTime: since,
            endTime: now,
          });
          found.push(...messages.map((message) => ({ ...message, mentionedMe: false })));
        } catch (error) {
          this.deps.log(`拉取绑定群消息失败：${chatId}`, error);
        }
      }

      const knownIds = new Set(state.inboxItems.map((item) => item.messageId));
      const consumed = new Set<string>();
      for (const followup of activeFollowups) {
        for (const id of followup.baselineMessageIds) consumed.add(id);
        for (const id of followup.seenMessageIds) consumed.add(id);
      }

      const candidates = selectInboxCandidates(found, {
        myOpenId,
        includeP2p: plan.includeP2p,
        includeMentions: plan.includeMentions,
        includeGroupMessages: plan.includeGroupMessages,
        groupAllowlist: parseGroupAllowlist(settings.inboxGroupAllowlist),
        filterBots: settings.inboxFilterBots,
        knownIds,
        consumedByFollowups: consumed,
        mutedChatIds,
        bindingChatIds: new Set(bindingChats),
      });

      if (candidates.length > 0) {
        const fresh = candidates.map((message) => toInboxItem(message, now));
        await this.deps.store.update((draft) => {
          draft.inboxItems = [...draft.inboxItems, ...fresh];
          draft.seenMessageIds = [
            ...new Set([...draft.seenMessageIds, ...fresh.map((item) => item.messageId)]),
          ].slice(-3000);
          draft.cursors.inbox = now;
        });
        const handledByBinding = await this.triggerGroupBindings(fresh, bindings, now);
        await this.maybeAutoTriage(
          settings,
          fresh.filter((item) => !handledByBinding.has(item.messageId)),
        );
      } else {
        await this.deps.store.update((draft) => {
          draft.cursors.inbox = now;
        });
      }
    } finally {
      this.polling = false;
    }
  }

  private async search(client: LarkClient, input: SearchMessagesInput): Promise<RawLarkMessage[]> {
    try {
      return await client.searchMessages(input);
    } catch (error) {
      this.deps.log("搜索飞书消息失败", error);
      return [];
    }
  }

  /**
   * Wakes the session bound to each new group message, then records the
   * dispatch on both the inbox item and the binding counters. A message that
   * already woke its bound session is never sent through global triage too.
   */
  private async triggerGroupBindings(
    items: readonly InboxItem[],
    bindings: readonly GroupBinding[],
    now: number,
  ): Promise<Set<string>> {
    const handled = new Set<string>();
    const perBinding = new Map<string, number>();
    for (const item of items) {
      if (item.chatType !== "group") continue;
      const binding = bindings.find((candidate) => candidate.chatId === item.chatId);
      if (!binding || !bindingShouldTrigger(binding, item)) continue;
      try {
        await this.deps.wake(binding.targetAgentId, buildBindingWakePrompt(item, binding));
      } catch (error) {
        this.deps.log(`唤起绑定会话失败：${binding.chatId}`, error);
        continue;
      }
      handled.add(item.messageId);
      const key = binding.id;
      perBinding.set(key, (perBinding.get(key) ?? 0) + 1);
    }
    if (handled.size === 0) return handled;
    await this.deps.store.update((draft) => {
      for (const item of draft.inboxItems) {
        if (!handled.has(item.messageId)) continue;
        item.dispatchedAt = now;
        const binding = bindings.find((candidate) => candidate.chatId === item.chatId);
        item.dispatchedAgentId = binding?.targetAgentId ?? item.dispatchedAgentId;
      }
      for (const binding of draft.groupBindings) {
        const count = perBinding.get(binding.id);
        if (!count) continue;
        binding.lastTriggeredAt = now;
        binding.triggerCount += count;
        binding.updatedAt = now;
      }
    });
    return handled;
  }

  private async maybeAutoTriage(
    settings: FeishuSettingsValues,
    items: readonly InboxItem[],
  ): Promise<void> {
    if (!settings.inboxAutoTriageEnabled) return;
    // Only direct messages are urgent enough to spend a triage turn on.
    const urgent = items.filter((item) => item.priority === "high");
    if (urgent.length === 0) return;
    const prompt = buildTriagePrompt(urgent);
    let agentId = "";
    try {
      const hasTriageModel = Boolean(
        settings.triageProfileId.trim() ||
          settings.triageProvider.trim() ||
          settings.triageModel.trim() ||
          settings.inboxAutoTriageWorkspaceId.trim(),
      );
      if (settings.inboxAutoTriageTargetAgentId.trim()) {
        await this.deps.wake(settings.inboxAutoTriageTargetAgentId.trim(), prompt);
        agentId = settings.inboxAutoTriageTargetAgentId.trim();
      } else if (this.deps.createTriageAgent && hasTriageModel) {
        const created = await this.deps.createTriageAgent(prompt);
        agentId = created.agentId;
      } else if (settings.inboxAutoTriageWorkspaceId.trim()) {
        const created = await this.deps.createAgent(
          settings.inboxAutoTriageWorkspaceId.trim(),
          prompt,
        );
        agentId = created.agentId;
      } else {
        return;
      }
    } catch (error) {
      this.deps.log("自动分诊触发失败", error);
      return;
    }

    const now = this.now();
    const ids = new Set(urgent.map((item) => item.messageId));
    await this.deps.store.update((draft) => {
      for (const item of draft.inboxItems) {
        if (!ids.has(item.messageId)) continue;
        item.triagedAt = now;
        item.dispatchedAt = now;
        item.dispatchedAgentId = agentId;
      }
    });
  }
}
