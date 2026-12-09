import type { FeishuSettingsValues } from "../shared/settings.ts";
import type { InboxItem, RawLarkMessage } from "../shared/types.ts";
import type { LarkClient, SearchMessagesInput } from "./lark-client.ts";
import { isQuietHours } from "./quiet-hours.ts";
import type { FeishuStore } from "./store.ts";

export function isBotMessage(message: RawLarkMessage): boolean {
  if (message.isBot) return true;
  const kind = message.senderType.toLowerCase();
  return kind.includes("bot") || kind.includes("app");
}

export function inboxPriorityFor(message: RawLarkMessage): InboxItem["priority"] {
  return message.chatType === "p2p" ? "high" : "medium";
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
    isMention: message.chatType !== "p2p",
    dispatchedAt: null,
    dispatchedAgentId: "",
    triagedAt: null,
  };
}

export interface InboxCandidateOptions {
  myOpenId: string;
  includeP2p: boolean;
  includeMentions: boolean;
  filterBots: boolean;
  /** Message ids already shown in the inbox. */
  knownIds: ReadonlySet<string>;
  /** Message ids that an active follow-up already reports on. */
  consumedByFollowups: ReadonlySet<string>;
  /** Extra message ids to ignore, for example ones already seen this poll. */
  extraIds?: ReadonlySet<string>;
}

export function selectInboxCandidates(
  messages: readonly RawLarkMessage[],
  options: InboxCandidateOptions,
): RawLarkMessage[] {
  const myOpenId = options.myOpenId.trim();
  const seen = new Set<string>();
  const result: RawLarkMessage[] = [];

  for (const message of messages) {
    if (message.messageId === "" || message.deleted) continue;
    if (seen.has(message.messageId)) continue;
    seen.add(message.messageId);
    if (options.knownIds.has(message.messageId)) continue;
    if (options.consumedByFollowups.has(message.messageId)) continue;
    if (options.extraIds?.has(message.messageId)) continue;
    if (myOpenId !== "" && message.senderId === myOpenId) continue;
    if (options.filterBots && isBotMessage(message)) continue;
    const p2p = message.chatType === "p2p";
    if (p2p && !options.includeP2p) continue;
    if (!p2p && !options.includeMentions) continue;
    result.push(message);
  }

  return result;
}

export function buildTriagePrompt(items: readonly InboxItem[]): string {
  const lines = items.slice(0, 12).map((item, index) => {
    const sender = item.senderName || item.senderId || "未知成员";
    const body = item.content.replace(/\s+/g, " ").slice(0, 160);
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

      const overlap = this.deps.overlapMs ?? 10 * 60 * 1000;
      const initial = this.deps.initialLookbackMs ?? 2 * 60 * 60 * 1000;
      const cursor = state.cursors.inbox > 0 ? state.cursors.inbox : now - initial;
      const since = Math.max(cursor - overlap, now - 7 * 24 * 60 * 60 * 1000);

      const found: RawLarkMessage[] = [];
      if (settings.inboxIncludeP2p) {
        const input: SearchMessagesInput = {
          chatType: "p2p",
          startTime: since,
          endTime: now,
          pageSize: 50,
        };
        found.push(...(await this.search(client, input)));
      }
      if (settings.inboxIncludeMentions) {
        const input: SearchMessagesInput = {
          chatType: "group",
          isAtMe: true,
          startTime: since,
          endTime: now,
          pageSize: 50,
        };
        found.push(...(await this.search(client, input)));
      }

      const knownIds = new Set(state.inboxItems.map((item) => item.messageId));
      const consumed = new Set<string>();
      for (const followup of activeFollowups) {
        for (const id of followup.baselineMessageIds) consumed.add(id);
        for (const id of followup.seenMessageIds) consumed.add(id);
      }

      const candidates = selectInboxCandidates(found, {
        myOpenId,
        includeP2p: settings.inboxIncludeP2p,
        includeMentions: settings.inboxIncludeMentions,
        filterBots: settings.inboxFilterBots,
        knownIds,
        consumedByFollowups: consumed,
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
        await this.maybeAutoTriage(settings, fresh);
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
      if (settings.inboxAutoTriageTargetAgentId.trim()) {
        await this.deps.wake(settings.inboxAutoTriageTargetAgentId.trim(), prompt);
        agentId = settings.inboxAutoTriageTargetAgentId.trim();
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
