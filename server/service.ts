import { randomUUID } from "node:crypto";
import { DEFAULT_SETTINGS, type FeishuSettingsValues } from "../shared/settings.ts";
import type {
  ConnectionState,
  FeishuFollowup,
  InboxItem,
  InboxStatus,
  StoredState,
} from "../shared/types.ts";
import type { PublicState } from "../shared/contracts.ts";
import { createAgentInWorkspace, createAgentWaker, type AgentWaker, type PaseoApiLike } from "./agent-waker.ts";
import { FollowupEngine } from "./followup-engine.ts";
import { InboxEngine, buildTriagePrompt } from "./inbox-engine.ts";
import { createLarkClient, type LarkClient, type LarkIdentity } from "./lark-client.ts";
import { isQuietHours } from "./quiet-hours.ts";
import { FeishuStore, pruneInboxItems } from "./store.ts";

export function buildDispatchPrompt(items: readonly InboxItem[]): string {
  const lines = items.slice(0, 20).map((item, index) => {
    const sender = item.senderName || item.senderId || "未知成员";
    const where = item.chatName || (item.chatType === "p2p" ? "私聊" : "群聊");
    const body = item.content.replace(/\s+/g, " ").slice(0, 400);
    return `${index + 1}. [${where}] ${sender}：${body}`;
  });
  return [
    "我从飞书收件箱挑了几条消息给你，请帮我处理。需要回复的内容先给出草稿，不要直接在飞书里发送，我确认后再自己发。",
    "",
    lines.join("\n"),
  ].join("\n");
}

function toPublicFollowup(followup: FeishuFollowup) {
  return {
    id: followup.id,
    label: followup.label,
    chatId: followup.chatId,
    chatName: followup.chatName,
    chatType: followup.chatType,
    threadId: followup.threadId,
    targetAgentId: followup.targetAgentId,
    targetWorkspaceId: followup.targetWorkspaceId,
    targetSource: followup.targetSource,
    createdAt: followup.createdAt,
    updatedAt: followup.updatedAt,
    lastReplyAt: followup.lastReplyAt,
    replyCount: followup.replyCount,
    status: followup.status,
    timeoutNotifiedAt: followup.timeoutNotifiedAt,
    closedAt: followup.closedAt,
  };
}

export interface WatchFollowupInput {
  chatId: string;
  label?: string;
  threadId?: string;
  messageId?: string;
  targetAgentId: string;
  targetWorkspaceId?: string;
  targetSource?: string;
}

export interface ServiceDeps {
  stateFile: string;
  getSettings: () => Promise<FeishuSettingsValues>;
  getPaseo: () => PaseoApiLike | null;
  log: (message: string, error?: unknown) => void;
  now?: () => number;
}

/**
 * Owns the persisted state, both pollers and every action the RPC layer and the
 * agent tools expose. Nothing here talks to Feishu except through lark-cli reads.
 */
export class FeishuFollowupService {
  readonly store: FeishuStore;
  private readonly getSettings: () => Promise<FeishuSettingsValues>;
  private readonly getPaseo: () => PaseoApiLike | null;
  private readonly log: (message: string, error?: unknown) => void;
  private readonly now: () => number;
  private readonly waker: AgentWaker;
  private readonly followups: FollowupEngine;
  private readonly inbox: InboxEngine;
  private connection: ConnectionState = {
    status: "unknown",
    message: "",
    userName: "",
    openId: "",
    profile: "",
    brand: "",
    checkedAt: 0,
  };
  private clientKey = "";
  private client: LarkClient | null = null;

  constructor(deps: ServiceDeps) {
    this.getSettings = deps.getSettings;
    this.getPaseo = deps.getPaseo;
    this.log = deps.log;
    this.now = deps.now ?? Date.now;
    this.store = new FeishuStore(deps.stateFile, this.now);
    this.waker = createAgentWaker({ getPaseo: deps.getPaseo, log: deps.log });

    this.followups = new FollowupEngine({
      store: this.store,
      getSettings: () => this.settings(),
      getClient: (settings) => this.clientFor(settings),
      wake: (agentId, text) => this.waker.wake(agentId, text),
      log: deps.log,
      now: this.now,
    });

    this.inbox = new InboxEngine({
      store: this.store,
      getSettings: () => this.settings(),
      getClient: (settings) => this.clientFor(settings),
      wake: (agentId, text) => this.waker.wake(agentId, text),
      createAgent: async (workspaceId, prompt) => {
        const api = this.getPaseo();
        if (!api) throw new Error("Paseo 会话未连接");
        return createAgentInWorkspace(api, { workspaceId, prompt, title: "飞书收件箱分诊" });
      },
      log: deps.log,
      now: this.now,
    });
  }

  private async settings(): Promise<FeishuSettingsValues> {
    try {
      return await this.getSettings();
    } catch (error) {
      this.log("读取插件设置失败，使用默认值", error);
      return DEFAULT_SETTINGS;
    }
  }

  private clientFor(settings: FeishuSettingsValues): LarkClient {
    const key = `${settings.larkCliPath}\u0000${settings.larkProfile}`;
    if (!this.client || this.clientKey !== key) {
      this.client = createLarkClient({
        cliPath: settings.larkCliPath,
        profile: settings.larkProfile,
      });
      this.clientKey = key;
    }
    return this.client;
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  start(): void {
    this.followups.start();
    this.inbox.start();
  }

  stop(): void {
    this.followups.stop();
    this.inbox.stop();
  }

  /** Re-evaluates both schedules after settings change or a follow-up edit. */
  async resync(): Promise<void> {
    await this.store.load();
    await this.followups.sync();
    await this.inbox.sync();
  }

  async state(): Promise<PublicState> {
    await this.store.load();
    const settings = await this.settings();
    await this.prune(settings);
    const state = this.store.snapshot();
    const newInbox = state.inboxItems.filter((item) => item.status === "new").length;
    return {
      followups: state.followups.map(toPublicFollowup),
      inboxItems: state.inboxItems.map((item) => ({ ...item })),
      connection: { ...this.connection },
      counts: {
        activeFollowups: state.followups.filter((item) => item.status === "active").length,
        newInbox,
        totalInbox: state.inboxItems.length,
      },
      followupScanAt: state.cursors.followup ?? 0,
      inboxScanAt: state.cursors.inbox ?? 0,
      followupEnabled: settings.followupEnabled,
      inboxEnabled: settings.inboxEnabled,
      quietHours: {
        enabled: settings.quietHoursEnabled,
        active:
          settings.quietHoursEnabled &&
          isQuietHours(this.now(), settings.quietHoursStart, settings.quietHoursEnd),
        start: settings.quietHoursStart,
        end: settings.quietHoursEnd,
      },
    };
  }

  private async prune(settings: FeishuSettingsValues): Promise<void> {
    const state = this.store.snapshot();
    const pruned = pruneInboxItems(state.inboxItems, settings.inboxRetentionDays, this.now());
    if (pruned.length === state.inboxItems.length) return;
    await this.store.update((draft) => {
      draft.inboxItems = pruned;
    });
  }

  async testConnection(overrides: { larkCliPath?: string; larkProfile?: string } = {}): Promise<{
    ok: boolean;
    message: string;
    userName: string;
    openId: string;
    profile: string;
    brand: string;
    tokenStatus: string;
  }> {
    const settings = await this.settings();
    // Test exactly what the user typed, even before the settings are saved.
    const effective: FeishuSettingsValues = {
      ...settings,
      larkCliPath: overrides.larkCliPath?.trim() || settings.larkCliPath,
      larkProfile: overrides.larkProfile !== undefined ? overrides.larkProfile.trim() : settings.larkProfile,
    };
    try {
      const identity: LarkIdentity = await this.clientFor(effective).whoami();
      const tokenReady = identity.tokenStatus === "ready" || identity.tokenStatus === "valid";
      const ok = identity.identity === "user" && tokenReady;
      this.connection = {
        status: ok ? "ready" : "error",
        message: ok
          ? `已连接，以用户身份读取（${identity.brand || "feishu"}）`
          : `当前身份 ${identity.identity || "未知"}，令牌状态 ${identity.tokenStatus || "未知"}`,
        userName: identity.userName,
        openId: identity.openId,
        profile: identity.profile || effective.larkProfile,
        brand: identity.brand,
        checkedAt: this.now(),
      };
      if (identity.openId) {
        await this.store.update((draft) => {
          draft.meta.myOpenId = identity.openId;
          draft.meta.myName = identity.userName;
        });
      }
      return {
        ok,
        message: this.connection.message,
        userName: identity.userName,
        openId: identity.openId,
        profile: this.connection.profile,
        brand: identity.brand,
        tokenStatus: identity.tokenStatus,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.connection = {
        status: "error",
        message,
        userName: "",
        openId: "",
        profile: settings.larkProfile,
        brand: "",
        checkedAt: this.now(),
      };
      return {
        ok: false,
        message,
        userName: "",
        openId: "",
        profile: settings.larkProfile,
        brand: "",
        tokenStatus: "",
      };
    }
  }

  async refresh(scope: "all" | "followup" | "inbox"): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const parts: string[] = [];
    if (scope === "all" || scope === "followup") {
      try {
        await this.followups.pollOnce();
        parts.push("已检查跟进");
      } catch (error) {
        this.log("手动刷新跟进失败", error);
        parts.push(`跟进检查失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (scope === "all" || scope === "inbox") {
      try {
        await this.inbox.pollOnce();
        parts.push("已检查收件箱");
      } catch (error) {
        this.log("手动刷新收件箱失败", error);
        parts.push(`收件箱检查失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { ok: true, message: parts.join("，") || "没有需要检查的内容", state: await this.state() };
  }

  async watch(input: WatchFollowupInput): Promise<{ followup: FeishuFollowup; state: PublicState }> {
    const settings = await this.settings();
    const chatId = input.chatId.trim();
    if (!chatId) throw new Error("缺少会话 id");
    const targetAgentId = input.targetAgentId.trim();
    if (!targetAgentId) throw new Error("缺少目标会话 id");

    const messages = await this.clientFor(settings).listChatMessages({
      chatId,
      pageSize: 50,
      order: "desc",
    });
    const threadId = (input.threadId ?? "").trim();
    const baseline = messages
      .filter((message) => (threadId ? message.threadId === threadId : true))
      .map((message) => message.messageId);
    const first = messages.find((message) => message.chatId === chatId);
    const now = this.now();
    const followup: FeishuFollowup = {
      id: randomUUID(),
      label: (input.label ?? "").trim() || first?.chatName || chatId,
      chatId,
      chatName: first?.chatName ?? "",
      chatType: first?.chatType ?? "unknown",
      threadId,
      baselineMessageIds: baseline,
      seenMessageIds: [],
      targetAgentId,
      targetWorkspaceId: (input.targetWorkspaceId ?? "").trim(),
      targetSource: (input.targetSource ?? "").trim(),
      createdAt: now,
      updatedAt: now,
      lastReplyAt: null,
      replyCount: 0,
      status: "active",
      timeoutNotifiedAt: null,
      closedAt: null,
    };

    await this.store.update((draft) => {
      draft.followups = [...draft.followups.filter((item) => item.chatId !== chatId || item.threadId !== threadId), followup];
      draft.seenMessageIds = [...new Set([...draft.seenMessageIds, ...baseline])].slice(-3000);
    });
    await this.followups.sync();
    return { followup, state: await this.state() };
  }

  async closeFollowup(id: string): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const now = this.now();
    let found = false;
    await this.store.update((draft) => {
      const target = draft.followups.find((item) => item.id === id);
      if (!target) return;
      found = true;
      target.status = "closed";
      target.closedAt = now;
      target.updatedAt = now;
    });
    await this.followups.sync();
    return {
      ok: found,
      message: found ? "跟进已结束" : "没有找到这条跟进",
      state: await this.state(),
    };
  }

  async deleteFollowup(id: string): Promise<{ ok: boolean; message: string; state: PublicState }> {
    let found = false;
    await this.store.update((draft) => {
      const before = draft.followups.length;
      draft.followups = draft.followups.filter((item) => item.id !== id);
      found = draft.followups.length !== before;
    });
    await this.followups.sync();
    return {
      ok: found,
      message: found ? "跟进已删除" : "没有找到这条跟进",
      state: await this.state(),
    };
  }

  async listFollowups(includeClosed = true, targetAgentId?: string): Promise<FeishuFollowup[]> {
    await this.store.load();
    return this.store
      .snapshot()
      .followups.filter((item) => {
        if (!includeClosed && item.status === "closed") return false;
        if (targetAgentId && item.targetAgentId !== targetAgentId) return false;
        return true;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async inboxItems(status: InboxStatus | "all" = "new"): Promise<InboxItem[]> {
    await this.store.load();
    const settings = await this.settings();
    await this.prune(settings);
    return this.store
      .snapshot()
      .inboxItems.filter((item) => status === "all" || item.status === status)
      .sort((a, b) => b.seenAt - a.seenAt);
  }

  async markInboxItem(
    messageId: string,
    status: InboxStatus,
  ): Promise<{ ok: boolean; message: string; state: PublicState }> {
    let found = false;
    await this.store.update((draft) => {
      const item = draft.inboxItems.find((entry) => entry.messageId === messageId);
      if (!item) return;
      found = true;
      item.status = status;
      if (status === "new") {
        // Restoring a dispatched item puts it back in the pending list.
        item.dispatchedAt = null;
        item.dispatchedAgentId = "";
      }
    });
    return {
      ok: found,
      message: found
        ? status === "done"
          ? "已标记为已办"
          : status === "ignored"
            ? "已忽略"
            : "已移回待处理"
        : "没有找到这条收件箱消息",
      state: await this.state(),
    };
  }

  private async itemsFor(messageIds: readonly string[]): Promise<InboxItem[]> {
    await this.store.load();
    const wanted = new Set(messageIds);
    return this.store.snapshot().inboxItems.filter((item) => wanted.has(item.messageId));
  }

  async dispatchToAgent(
    messageIds: readonly string[],
    agentId: string,
  ): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const items = await this.itemsFor(messageIds);
    if (items.length === 0) {
      return { ok: false, message: "没有找到选中的消息", state: await this.state() };
    }
    await this.waker.wake(agentId, buildDispatchPrompt(items));
    await this.markDispatched(items, agentId);
    return {
      ok: true,
      message: `已把 ${items.length} 条消息交给会话 ${agentId}`,
      state: await this.state(),
    };
  }

  async dispatchToNewAgent(
    messageIds: readonly string[],
    workspaceId: string,
    provider: string,
  ): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const api = this.getPaseo();
    if (!api) {
      return { ok: false, message: "Paseo 会话未连接", state: await this.state() };
    }
    const items = await this.itemsFor(messageIds);
    if (items.length === 0) {
      return { ok: false, message: "没有找到选中的消息", state: await this.state() };
    }
    const created = await createAgentInWorkspace(api, {
      workspaceId,
      provider,
      prompt: buildDispatchPrompt(items),
      title: `飞书收件箱：${items.length} 条消息`,
    });
    await this.markDispatched(items, created.agentId);
    return {
      ok: true,
      message: `已新建会话 ${created.agentId}（${created.provider}）处理 ${items.length} 条消息`,
      state: await this.state(),
    };
  }

  async runTriage(
    options: { agentId?: string; workspaceId?: string } = {},
  ): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const settings = await this.settings();
    const items = await this.inboxItems("new");
    const high = items.filter((item) => item.priority === "high");
    const target = high.length > 0 ? high : items;
    if (target.length === 0) {
      return { ok: false, message: "收件箱里没有待处理消息", state: await this.state() };
    }

    const prompt = buildTriagePrompt(target);
    const requestedAgentId = options.agentId?.trim() ?? "";
    const requestedWorkspaceId = options.workspaceId?.trim() ?? "";

    if (requestedAgentId || settings.inboxAutoTriageTargetAgentId.trim()) {
      const agentId = requestedAgentId || settings.inboxAutoTriageTargetAgentId.trim();
      await this.waker.wake(agentId, prompt);
      return {
        ok: true,
        message: `已请会话 ${agentId} 梳理 ${target.length} 条消息`,
        state: await this.state(),
      };
    }

    if (requestedWorkspaceId || settings.inboxAutoTriageWorkspaceId.trim()) {
      const api = this.getPaseo();
      if (!api) {
        return { ok: false, message: "Paseo 会话未连接", state: await this.state() };
      }
      const created = await createAgentInWorkspace(api, {
        workspaceId: requestedWorkspaceId || settings.inboxAutoTriageWorkspaceId.trim(),
        prompt,
        title: "飞书收件箱梳理",
      });
      return {
        ok: true,
        message: `已在工作区新建会话 ${created.agentId}（${created.provider}）`,
        state: await this.state(),
      };
    }

    return {
      ok: false,
      message: "还没有选择分诊会话或工作区，请挑一个后再试",
      state: await this.state(),
    };
  }

  private async markDispatched(items: readonly InboxItem[], agentId: string): Promise<void> {
    const ids = new Set(items.map((item) => item.messageId));
    const now = this.now();
    await this.store.update((draft) => {
      for (const item of draft.inboxItems) {
        if (!ids.has(item.messageId)) continue;
        item.dispatchedAt = now;
        item.dispatchedAgentId = agentId;
      }
    });
  }

  /** Used by tests and the smoke script. */
  snapshot(): StoredState {
    return this.store.snapshot();
  }
}
