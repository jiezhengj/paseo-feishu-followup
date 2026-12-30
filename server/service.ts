import { randomUUID } from "node:crypto";
import type { spawn } from "node:child_process";
import { DEFAULT_SETTINGS, type FeishuSettingsValues } from "../shared/settings.ts";
import type {
  ApiCallSource,
  ChatKind,
  ConnectionState,
  FeishuFollowup,
  GroupBinding,
  GroupReplyMode,
  InboxItem,
  InboxStatus,
  MutedChat,
  StoredState,
} from "../shared/types.ts";
import type {
  AgentTargets,
  PublicAgentTarget,
  PublicState,
  PublicTriageProfile,
  PublicTriageProvider,
  TriageOptions,
} from "../shared/contracts.ts";
import { createAgentInWorkspace, createAgentWaker, type AgentWaker, type PaseoApiLike } from "./agent-waker.ts";
import { recordApiMetrics, rollApiMetricsDay } from "./api-metrics.ts";
import { BotEventEngine } from "./bot-event-engine.ts";
import { FollowupEngine } from "./followup-engine.ts";
import {
  InboxEngine,
  buildTriagePrompt,
  sortInboxItemsChronologically,
} from "./inbox-engine.ts";
import {
  createLarkClient,
  LarkCliError,
  type ApiCallEvent,
  type LarkClient,
  type LarkClientConfig,
  type LarkIdentity,
} from "./lark-client.ts";
import { LarkCommandError } from "./lark-command.ts";
import { isQuietHours } from "./quiet-hours.ts";
import { FeishuStore, pruneInboxItems, pruneMutedChats } from "./store.ts";
import { isExplicitTargetSource } from "./target-routing.ts";

/**
 * Newest first. A poll batch stamps one `seenAt` on every message it found, so
 * the Feishu time breaks the tie and the id keeps the order stable.
 */
export function compareInboxItems(left: InboxItem, right: InboxItem): number {
  if (right.seenAt !== left.seenAt) return right.seenAt - left.seenAt;
  if (right.createTime !== left.createTime) return right.createTime > left.createTime ? 1 : -1;
  if (right.messageId === left.messageId) return 0;
  return right.messageId > left.messageId ? 1 : -1;
}

export function buildDispatchPrompt(items: readonly InboxItem[], ownerName = ""): string {
  const ordered = sortInboxItemsChronologically(items);
  const lines = ordered.slice(0, 20).map((item, index) => {
    const sender = item.senderName || item.senderId || "未知成员";
    const where = item.chatName || (item.chatType === "p2p" ? "私聊" : "群聊");
    const trimmed = item.content.trim();
    const body =
      trimmed.length > 6000
        ? `${trimmed.slice(0, 6000)}…（正文过长已截断，请按 message_id 拉取全文）`
        : trimmed || "（没有文本内容）";
    const thread = item.threadId ? `，thread_id: ${item.threadId}` : "";
    return `${index + 1}. [${where}]（chat_id: ${item.chatId}，message_id: ${item.messageId}${thread}）${sender}：\n${body}`;
  });
  const identityHint = ownerName.trim()
    ? `「我是 ${ownerName.trim()} 的 AI 分身」`
    : "「我是对方的 AI 分身」";
  return [
    `我从飞书收件箱派发了以下消息给你接管处理。如需回复，可直接通过官方 lark-cli 回复对应对话（请在回复开头自然注明身份，例如${identityHint}，让对方知道当前由 AI 分身代为回复），并在本会话简短汇报已发内容。`,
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
    botBacked: followup.botBacked === true,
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

export interface TriageRequest {
  agentId?: string;
  workspaceId?: string;
  profileId?: string;
  provider?: string;
  model?: string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Normalizes one `config.agentProfiles` entry, tolerating partial shapes. */
export function toTriageProfile(entry: unknown): PublicTriageProfile | null {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  const id = text(record.id);
  if (!id) return null;
  return {
    id,
    name: text(record.name) || id,
    provider: text(record.provider),
    model: text(record.model),
    modeId: text(record.modeId),
    thinkingOptionId: text(record.thinkingOptionId),
    systemPrompt: text(record.systemPrompt),
    notes: text(record.notes),
  };
}

/** Cache TTL for chat metadata & bot membership checks (24h). */
const CHAT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** The daemon rejects fetch_agents pages larger than this. */
const AGENT_TARGET_PAGE_LIMIT = 200;

// A hand-over or a rebuild inherits what the previous record for the same
// conversation already accounted for, so replies that arrived while it was
// owned elsewhere still reach the session that owns it now. A record left
// untouched for longer than this is treated as cold: inheriting it would
// replay a long backlog as if it were new mail.
const INHERIT_BASELINE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Upper bound on pages walked when collecting sessions, so one RPC stays cheap. */
const AGENT_TARGET_MAX_PAGES = 6;

/** How the session picker wants the daemon's session list narrowed. */
export interface ListAgentTargetsOptions {
  includeSubagents?: boolean;
  limit?: number;
}

/** Normalizes one agent list entry into a pickable dispatch target. */
export function toAgentTarget(entry: unknown): PublicAgentTarget | null {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  const agent = (record.agent ?? null) as Record<string, unknown> | null;
  if (!agent || typeof agent !== "object") return null;
  const id = text(agent.id);
  if (!id) return null;
  const project = (record.project ?? null) as Record<string, unknown> | null;
  const internal = agent.internal === true;
  const background = agent.background === true;
  if (internal || background) return null;
  if (text(agent.archivedAt)) return null;
  const labels = (agent.labels ?? null) as Record<string, unknown> | null;
  return {
    id,
    title: text(agent.title),
    status: text(agent.status),
    provider: text(agent.provider),
    projectName: project && typeof project === "object" ? text(project.projectName) : "",
    workspaceName: project && typeof project === "object" ? text(project.workspaceName) : "",
    cwd: text(agent.cwd),
    updatedAt: text(agent.lastUserMessageAt) || text(agent.updatedAt),
    parentAgentId: labels && typeof labels === "object" ? text(labels["paseo.parent-agent-id"]) : "",
  };
}

/** Normalizes one providers snapshot entry, tolerating entries without models. */
export function toTriageProvider(entry: unknown): PublicTriageProvider | null {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  if (record.enabled === false) return null;
  const provider = text(record.provider);
  if (!provider) return null;
  const rawModels = Array.isArray(record.models) ? record.models : [];
  const models = rawModels
    .map((model) => {
      if (!model || typeof model !== "object") return null;
      const item = model as Record<string, unknown>;
      const id = text(item.id);
      if (!id) return null;
      return {
        id,
        label: text(item.label) || id,
        isDefault: item.isDefault === true,
      };
    })
    .filter((model): model is { id: string; label: string; isDefault: boolean } => model !== null);
  return { provider, label: text(record.label) || provider, models };
}

export interface ServiceDeps {
  stateFile: string;
  getSettings: () => Promise<FeishuSettingsValues>;
  getPaseo: () => PaseoApiLike | null;
  log: (message: string, error?: unknown) => void;
  now?: () => number;
  /** Overridable so tests can exercise follow-up bookkeeping without lark-cli. */
  createClient?: (config: LarkClientConfig) => LarkClient;
  /** Overridable so tests never spawn a real `lark-cli` event consumer. */
  spawnFn?: typeof spawn;
}

/** Where an outbound message should be followed, and why it was skipped. */
export interface AutoFollowDecision {
  scope: "chat" | "thread" | null;
  threadId: string;
  reason: string;
}

/**
 * Decides how far a follow-up reaches for one outbound message. Private chats
 * follow the whole conversation, topic groups follow the single topic, and a
 * plain group is only followed when the user asked for it.
 */
export function decideAutoFollow(input: {
  chatMode: string;
  groupMessageType: string;
  threadId?: string;
  sentMessageId?: string;
  hasChatId: boolean;
  autoFollowGroupChat: boolean;
}): AutoFollowDecision {
  if (!input.hasChatId) {
    return { scope: null, threadId: "", reason: "缺少会话 id，无法建立跟进" };
  }
  const chatMode = input.chatMode.trim().toLowerCase();
  if (chatMode === "p2p") {
    return { scope: "chat", threadId: "", reason: "私聊跟进整个会话" };
  }
  const explicitThread = (input.threadId ?? "").trim();
  const sentMessageId = (input.sentMessageId ?? "").trim();
  const isTopicGroup = input.groupMessageType.trim().toLowerCase() === "thread";

  if (isTopicGroup) {
    // A topic group's root post id works as the thread handle for lark-cli.
    const handle = explicitThread || sentMessageId;
    if (!handle) {
      return { scope: null, threadId: "", reason: "话题群拿不到话题句柄，跳过" };
    }
    return { scope: "thread", threadId: handle, reason: "话题群跟进该话题" };
  }

  if (explicitThread) {
    return { scope: "thread", threadId: explicitThread, reason: "消息回复在话题里，跟进该话题" };
  }
  if (!input.autoFollowGroupChat) {
    return { scope: null, threadId: "", reason: "普通群未开启自动跟进" };
  }
  return { scope: "chat", threadId: "", reason: "按设置跟进整个群" };
}

export interface AutoWatchInput {
  chatId: string;
  threadId?: string;
  sentMessageId?: string;
  targetAgentId: string;
  /** The agent whose turn sent the message; used to protect dedicated ownership. */
  senderAgentId?: string;
  targetWorkspaceId?: string | null;
  autoFollowGroupChat: boolean;
  settings: FeishuSettingsValues;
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
  private readonly createClient: (config: LarkClientConfig) => LarkClient;
  private readonly waker: AgentWaker;
  private readonly followups: FollowupEngine;
  private readonly inbox: InboxEngine;
  private readonly botEvents: BotEventEngine;
  private connection: ConnectionState = {
    status: "unknown",
    kind: "other",
    message: "",
    details: [],
    userName: "",
    openId: "",
    profile: "",
    brand: "",
    checkedAt: 0,
  };
  private clientKey = "";
  private clientsBySource = new Map<ApiCallSource, LarkClient>();

  constructor(deps: ServiceDeps) {
    this.getSettings = deps.getSettings;
    this.getPaseo = deps.getPaseo;
    this.log = deps.log;
    this.now = deps.now ?? Date.now;
    this.createClient = deps.createClient ?? createLarkClient;
    this.store = new FeishuStore(deps.stateFile, this.now);
    this.waker = createAgentWaker({ getPaseo: deps.getPaseo, log: deps.log });

    this.followups = new FollowupEngine({
      store: this.store,
      getSettings: () => this.settings(),
      getClient: (settings) => this.clientFor(settings, "followup"),
      wake: (agentId, text) => this.waker.wake(agentId, text),
      log: deps.log,
      now: this.now,
      isBotEventsReady: () => this.botEvents.snapshot().status === "ready",
    });

    this.inbox = new InboxEngine({
      store: this.store,
      getSettings: () => this.settings(),
      getClient: (settings) => this.clientFor(settings, "inbox"),
      wake: (agentId, text) => this.waker.wake(agentId, text),
      createAgent: async (workspaceId, prompt) => {
        const api = this.getPaseo();
        if (!api) throw new Error("Paseo 会话未连接");
        return createAgentInWorkspace(api, { workspaceId, prompt, title: "飞书收件箱分诊" });
      },
      createTriageAgent: async (prompt) => {
        const created = await this.startTriageSession(prompt, {});
        return { agentId: created.agentId };
      },
      log: deps.log,
      now: this.now,
    });

    this.botEvents = new BotEventEngine({
      store: this.store,
      getSettings: () => this.settings(),
      wake: (agentId, text) => this.waker.wake(agentId, text),
      log: deps.log,
      now: this.now,
      spawnFn: deps.spawnFn,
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

  private recordApiCall(source: ApiCallSource, event: ApiCallEvent): void {
    void this.store
      .update((draft) => {
        draft.apiMetrics = recordApiMetrics(draft.apiMetrics, {
          source,
          method: event.method,
          count: event.count,
          quotaExceeded: event.quotaExceeded,
          succeeded: event.succeeded,
          now: this.now(),
        });
      })
      .catch(() => {
        // metrics persistence must never break normal calls
      });
  }

  private clientFor(settings: FeishuSettingsValues, source: ApiCallSource = "manual"): LarkClient {
    const key = `${settings.larkCliPath}\u0000${settings.larkProfile}`;
    if (this.clientKey !== key) {
      this.clientsBySource.clear();
      this.clientKey = key;
    }
    let client = this.clientsBySource.get(source);
    if (!client) {
      client = this.createClient({
        cliPath: settings.larkCliPath,
        profile: settings.larkProfile,
        onApiCall: (event) => this.recordApiCall(source, event),
      });
      this.clientsBySource.set(source, client);
    }
    return client;
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  start(): void {
    this.followups.start();
    this.inbox.start();
    this.botEvents.start();
    void this.reconcileBotBackedFollowups()
      .catch((error) => this.log("校验机器人是否在群失败", error))
      .finally(() => {
        void this.followups.sync().catch(() => undefined);
      });
  }

  stop(): void {
    this.followups.stop();
    this.inbox.stop();
    this.botEvents.stop();
  }

  /** Re-evaluates schedules and bot event listener after settings or binding edits. */
  async resync(): Promise<void> {
    await this.store.load();
    await this.reconcileBotBackedFollowups().catch((error) =>
      this.log("校验机器人是否在群失败", error),
    );
    await this.followups.sync();
    await this.inbox.sync();
    await this.botEvents.sync();
  }

  async state(): Promise<PublicState> {
    await this.store.load();
    const settings = await this.settings();
    await this.prune(settings);
    const state = this.store.snapshot();
    const newItems = state.inboxItems.filter((item) => item.status === "new");
    const newInbox = newItems.length;
    // Sidebar badge stays quiet for low priority group traffic.
    const newBadgeInbox = newItems.filter((item) => item.priority !== "low").length;
    return {
      followups: state.followups.map(toPublicFollowup),
      inboxItems: [...state.inboxItems].sort(compareInboxItems).map((item) => ({ ...item })),
      connection: { ...this.connection },
      counts: {
        activeFollowups: state.followups.filter((item) => item.status === "active").length,
        newInbox,
        newBadgeInbox,
        totalInbox: state.inboxItems.length,
      },
      followupScanAt: state.cursors.followup ?? 0,
      inboxScanAt: state.cursors.inbox ?? 0,
      followupEnabled: settings.followupEnabled,
      inboxEnabled: settings.inboxEnabled,
      mutedChats: state.mutedChats.map((item) => ({ ...item })),
      groupBindings: state.groupBindings.map((item) => ({ ...item })),
      quietHours: {
        enabled: settings.quietHoursEnabled,
        active:
          settings.quietHoursEnabled &&
          isQuietHours(this.now(), settings.quietHoursStart, settings.quietHoursEnd),
        start: settings.quietHoursStart,
        end: settings.quietHoursEnd,
      },
      apiMetrics: rollApiMetricsDay(state.apiMetrics, this.now()),
      botEvents: this.botEvents.snapshot(),
    };
  }

  private async prune(settings: FeishuSettingsValues): Promise<void> {
    const state = this.store.snapshot();
    const pruned = pruneInboxItems(state.inboxItems, settings.inboxRetentionDays, this.now());
    const mutes = pruneMutedChats(state.mutedChats, this.now());
    if (pruned.length === state.inboxItems.length && mutes.length === state.mutedChats.length) {
      return;
    }
    await this.store.update((draft) => {
      draft.inboxItems = pruned;
      draft.mutedChats = mutes;
    });
  }

  async testConnection(overrides: { larkCliPath?: string; larkProfile?: string } = {}): Promise<{
    ok: boolean;
    kind: "ok" | "auth" | "spawn" | "other";
    message: string;
    details: string[];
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
    const cliPath = (effective.larkCliPath ?? "").trim() || "lark-cli";
    const profile = effective.larkProfile.trim();
    try {
      const identity: LarkIdentity = await this.clientFor(effective).whoami();
      const tokenReady =
        identity.tokenStatus === "ready" ||
        identity.tokenStatus === "valid" ||
        identity.tokenStatus === "needs_refresh";
      const ok = identity.identity === "user" && tokenReady;
      const kind: "ok" | "auth" = ok ? "ok" : "auth";
      const refreshNote = identity.tokenStatus === "needs_refresh" ? "，令牌将在下次请求时自动续期" : "";
      const resolvedProfile = identity.profile || profile;
      const details: string[] = [];
      if (!ok) {
        if (!profile) {
          details.push(
            `留空配置名时使用的是 CLI 默认 profile，可用 lark-cli config show 查看（当前默认：${identity.profile || "未知"}）`,
          );
        }
        if (identity.message) details.push(`CLI 原文：${identity.message}`);
        details.push("注意：lark-cli whoami 不带 --as user 时显示的是应用/机器人身份，不代表用户态已登录");
        details.push(`修复：lark-cli ${resolvedProfile ? `--profile ${resolvedProfile} ` : ""}auth login`);
      }
      this.connection = {
        status: ok ? "ready" : "error",
        kind,
        message: ok
          ? `已连接，以用户身份读取（${identity.brand || "feishu"}${refreshNote}）`
          : `profile「${identity.profile || profile || "CLI 默认"}」的用户身份未登录（令牌状态 ${identity.tokenStatus || "未知"}）`,
        details,
        userName: identity.userName,
        openId: identity.openId,
        profile: resolvedProfile,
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
        kind,
        message: this.connection.message,
        details: this.connection.details,
        userName: identity.userName,
        openId: identity.openId,
        profile: this.connection.profile,
        brand: identity.brand,
        tokenStatus: identity.tokenStatus,
      };
    } catch (error) {
      const failure = error instanceof Error ? error.message : String(error);
      // A missing binary and a missing login are different problems: only the first is a path fix.
      const spawnFailure =
        error instanceof LarkCommandError ||
        (error instanceof LarkCliError && error.code === "spawn") ||
        /ENOENT|EINVAL|找不到可执行的 lark-cli|找不到 lark-cli/.test(failure);
      if (spawnFailure) {
        const details = [
          `当前设置：${cliPath}${effective.larkProfile ? `（profile：${effective.larkProfile}）` : "（使用 CLI 默认 profile）"}`,
          `原始错误：${failure.slice(0, 400)}`,
          process.platform === "win32"
            ? "Windows 上 npm 全局安装只有 lark-cli.cmd，插件会自动解析；若仍失败，请把该路径填成 lark-cli.cmd 或 lark-cli.exe 的完整路径（可用 where lark-cli 查找）"
            : "请确认该项是本机可执行的 lark-cli，可用 `which lark-cli` 查看当前安装位置，或填成绝对路径",
        ];
        this.connection = {
          status: "error",
          kind: "spawn",
          message: "找不到可执行的 lark-cli",
          details,
          userName: "",
          openId: "",
          profile,
          brand: "",
          checkedAt: this.now(),
        };
        return {
          ok: false,
          kind: "spawn",
          message: this.connection.message,
          details: this.connection.details,
          userName: "",
          openId: "",
          profile,
          brand: "",
          tokenStatus: "",
        };
      }
      const details = [
        `执行的命令：${cliPath} ${profile ? `--profile ${profile} ` : ""}--as user whoami --json`,
        `错误摘要：${failure.slice(0, 400)}`,
      ];
      try {
        const probe = await this.clientFor(effective).autoIdentity();
        details.push(
          `CLI 默认身份：${probe.identity || "未知"}（${probe.available ? "可用" : "不可用"}，令牌状态 ${probe.tokenStatus || "未知"}）`,
        );
      } catch (probeError) {
        const probeMessage = probeError instanceof Error ? probeError.message : String(probeError);
        details.push(`无法探测 CLI 默认身份：${probeMessage.slice(0, 400)}`);
      }
      this.connection = {
        status: "error",
        kind: "other",
        message: "调用 lark-cli 失败",
        details,
        userName: "",
        openId: "",
        profile,
        brand: "",
        checkedAt: this.now(),
      };
      return {
        ok: false,
        kind: "other",
        message: this.connection.message,
        details: this.connection.details,
        userName: "",
        openId: "",
        profile,
        brand: "",
        tokenStatus: "",
      };
    }
  }

  async refresh(scope: "all" | "followup" | "inbox"): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const parts: string[] = [];
    if (scope === "all" || scope === "followup") {
      try {
        await this.followups.pollOnce({ force: true });
        parts.push("已检查跟进");
      } catch (error) {
        this.log("手动刷新跟进失败", error);
        parts.push(`跟进检查失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (scope === "all" || scope === "inbox") {
      try {
        await this.inbox.pollOnce({ force: true });
        parts.push("已检查收件箱");
      } catch (error) {
        this.log("手动刷新收件箱失败", error);
        parts.push(`收件箱检查失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { ok: true, message: parts.join("，") || "没有需要检查的内容", state: await this.state() };
  }

  /** Reads chat metadata from 24h local cache before hitting Feishu `chats/get`. */
  private async getCachedChatInfo(
    client: LarkClient,
    chatId: string,
    now: number,
  ): Promise<{ chatMode: string; name: string; groupMessageType: string } | null> {
    await this.store.load();
    const cached = this.store.snapshot().chatCache[chatId];
    if (
      cached &&
      now - cached.cachedAt < CHAT_CACHE_TTL_MS &&
      (cached.chatMode !== "" || cached.name !== "")
    ) {
      return {
        chatMode: cached.chatMode,
        name: cached.name,
        groupMessageType: cached.groupMessageType,
      };
    }
    try {
      const info = await client.getChatInfo(chatId);
      await this.store.update((draft) => {
        const prev = draft.chatCache[chatId];
        draft.chatCache[chatId] = {
          name: info.name || prev?.name || "",
          chatMode: info.chatMode || prev?.chatMode || "",
          groupMessageType: info.groupMessageType || prev?.groupMessageType || "",
          cachedAt: now,
          ...(prev?.botInChat !== undefined ? { botInChat: prev.botInChat } : {}),
          ...(prev?.botCheckedAt !== undefined ? { botCheckedAt: prev.botCheckedAt } : {}),
        };
      });
      return info;
    } catch (error) {
      this.log(`读取会话 ${chatId} 信息失败`, error);
      return null;
    }
  }

  /** Checks whether the app bot is in `chatId`, reusing the 24h cache unless forced. */
  private async getCachedBotInChat(
    client: LarkClient,
    chatId: string,
    now: number,
    forceRefresh = false,
  ): Promise<{ inChat: boolean; chatName: string; reason: string }> {
    if (typeof client.checkBotInChat !== "function") {
      return { inChat: false, chatName: "", reason: "" };
    }
    await this.store.load();
    const cached = this.store.snapshot().chatCache[chatId];
    if (
      !forceRefresh &&
      cached &&
      typeof cached.botInChat === "boolean" &&
      typeof cached.botCheckedAt === "number" &&
      now - cached.botCheckedAt < CHAT_CACHE_TTL_MS
    ) {
      return { inChat: cached.botInChat, chatName: cached.name, reason: "" };
    }
    const result =
      typeof client.checkBotInChat === "function"
        ? await client.checkBotInChat(chatId, { forceRefresh })
        : { inChat: false, chatName: "", reason: "" };
    await this.store.update((draft) => {
      const prev = draft.chatCache[chatId];
      draft.chatCache[chatId] = {
        name: result.chatName || prev?.name || "",
        chatMode: prev?.chatMode || (result.inChat ? "group" : ""),
        groupMessageType: prev?.groupMessageType || "",
        cachedAt: prev?.cachedAt || now,
        botInChat: result.inChat,
        botCheckedAt: now,
      };
    });
    return result;
  }

  /**
   * Re-verifies active bot-backed follow-ups against the chats the bot has
   * actually joined. A stale `botBacked: true` (for example from the old
   * `im chats get --as bot` check that returned ok for chats the bot was never
   * in) is corrected to `false` and its cached membership cleared, so the
   * polling engine takes over right away.
   */
  private async reconcileBotBackedFollowups(): Promise<void> {
    await this.store.load();
    const candidates = this.store
      .snapshot()
      .followups.filter((item) => item.status === "active" && item.botBacked === true);
    if (candidates.length === 0) return;
    const settings = await this.settings();
    const client = this.clientFor(settings, "followup");
    if (typeof client.checkBotInChat !== "function") return;
    const now = this.now();
    const chatIds = [...new Set(candidates.map((item) => item.chatId))];
    let corrected = false;
    for (const chatId of chatIds) {
      let result: { inChat: boolean; chatName: string; reason: string };
      try {
        result = await client.checkBotInChat(chatId);
      } catch (error) {
        this.log(`核验机器人是否在群 ${chatId} 失败`, error);
        continue;
      }
      const inChat = result.inChat;
      await this.store.update((draft) => {
        if (!inChat) {
          for (const item of draft.followups) {
            if (item.status !== "active" || item.chatId !== chatId || item.botBacked !== true) continue;
            item.botBacked = false;
            item.updatedAt = now;
            corrected = true;
          }
        }
        const prev = draft.chatCache[chatId];
        if (inChat) {
          draft.chatCache[chatId] = {
            name: result.chatName || prev?.name || "",
            chatMode: prev?.chatMode || "group",
            groupMessageType: prev?.groupMessageType || "",
            cachedAt: prev?.cachedAt || now,
            botInChat: true,
            botCheckedAt: now,
          };
        } else if (prev) {
          const { botInChat: _dropped, botCheckedAt: _droppedAt, ...rest } = prev;
          draft.chatCache[chatId] = rest;
        }
      });
      if (!inChat) this.log(`机器人不在群 ${chatId}，相关跟进已恢复轮询兜底`);
    }
    if (corrected) this.log("已纠正机器人不在群的跟进：botBacked 改为 false，恢复轮询");
  }

  async watch(input: WatchFollowupInput): Promise<{ followup: FeishuFollowup; state: PublicState }> {
    const settings = await this.settings();
    const chatId = input.chatId.trim();
    if (!chatId) throw new Error("缺少会话 id");
    const targetAgentId = input.targetAgentId.trim();
    if (!targetAgentId) throw new Error("缺少目标会话 id");

    const now = this.now();
    const threadId = (input.threadId ?? "").trim();
    const client = this.clientFor(settings);
    const messages = threadId
      ? await client.listThreadMessages({ threadId, chatId, pageSize: 50, order: "desc" })
      : await client.listChatMessages({ chatId, pageSize: 50, order: "desc" });
    const freshIds = messages
      .filter((message) => (threadId ? message.threadId === threadId : true))
      .map((message) => message.messageId);
    const baseline = this.inheritedBaseline(chatId, threadId, now) ?? freshIds;
    const first = messages.find((message) => message.chatId === chatId);

    // Reuse 24h chatCache before calling `chats/get`.
    const info = await this.getCachedChatInfo(client, chatId, now);
    const chatMode = (info?.chatMode ?? "").trim().toLowerCase();
    const groupName = (info?.name ?? "").trim();

    const chatType: ChatKind =
      chatMode === "p2p"
        ? "p2p"
        : chatMode === "group" || chatMode === "topic"
          ? "group"
          : (first?.chatType ?? "unknown");

    // If this is a group (or thread) and the app bot is inside, route replies via zero-quota bot events.
    let botBacked = false;
    if (chatType === "group" || threadId !== "") {
      const botCheck = await this.getCachedBotInChat(client, chatId, now);
      botBacked = botCheck.inChat;
    }

    const myOpenId = this.store.snapshot().meta.myOpenId.trim();
    const peers =
      chatType === "p2p"
        ? messages.filter((message) => message.senderId !== "" && message.senderId !== myOpenId)
        : [];
    // Prefer a human counterpart for the display name; when the direct chat has
    // only a bot/app (for example a bot notification chat), fall back to it.
    const peer = peers.find((message) => !message.isBot) ?? peers[0];
    const chatName = (chatType === "p2p" ? peer?.senderName || first?.chatName : groupName || first?.chatName) ?? "";
    const followup: FeishuFollowup = {
      id: randomUUID(),
      label: (input.label ?? "").trim() || chatName || chatId,
      chatId,
      chatName,
      chatType,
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
      botBacked,
    };

    await this.store.update((draft) => {
      // Same conversation, same topic: the previous record is closed and kept,
      // never dropped, so the hand-over stays auditable in the history.
      for (const item of draft.followups) {
        if (item.chatId !== chatId || item.threadId !== threadId) continue;
        if (item.status !== "active") continue;
        item.status = "closed";
        item.closedAt = now;
        item.updatedAt = now;
      }
      draft.followups = [...draft.followups, followup];
      draft.seenMessageIds = [...new Set([...draft.seenMessageIds, ...baseline])].slice(-3000);
    });
    await this.followups.sync();
    await this.botEvents.sync();
    return { followup, state: await this.state() };
  }

  // What the newest record for this very conversation already knew about: its
  // baseline plus everything it delivered. Empty when there is no such record,
  // or when it is too old to be worth carrying forward.
  private inheritedBaseline(chatId: string, threadId: string, now: number): string[] | null {
    const previous = this.store
      .snapshot()
      .followups.filter((item) => item.chatId === chatId && item.threadId === threadId)
      .sort((left, right) => right.updatedAt - left.updatedAt)[0];
    if (!previous) return null;
    if (now - previous.updatedAt > INHERIT_BASELINE_WINDOW_MS) return null;
    return [...new Set([...previous.baselineMessageIds, ...previous.seenMessageIds])];
  }

  async autoWatch(input: AutoWatchInput): Promise<{ created: boolean; reason: string; id?: string }> {
    const chatId = input.chatId.trim();
    if (!chatId) return { created: false, reason: "缺少会话 id" };
    let targetAgentId = input.targetAgentId.trim();
    if (!targetAgentId) return { created: false, reason: "缺少目标会话 id" };

    const client = this.clientFor(input.settings);
    const info = await this.getCachedChatInfo(client, chatId, this.now());
    const chatMode = (info?.chatMode ?? "").trim().toLowerCase();
    const groupMessageType = (info?.groupMessageType ?? "").trim().toLowerCase();

    const decision = decideAutoFollow({
      chatMode,
      groupMessageType,
      threadId: input.threadId,
      sentMessageId: input.sentMessageId,
      hasChatId: true,
      autoFollowGroupChat: input.autoFollowGroupChat,
    });
    if (decision.scope === null) return { created: false, reason: decision.reason };

    await this.store.load();
    const threadId = decision.scope === "thread" ? decision.threadId : "";
    const senderAgentId = (input.senderAgentId ?? "").trim();
    // A direct chat with a bot or an app never gets a human reply, so a
    // follow-up there would wake nobody and time out later.
    if (
      input.settings.followupFilterBots &&
      decision.scope === "chat" &&
      chatMode === "p2p" &&
      (await this.isBotDirectChat(client, chatId))
    ) {
      return { created: false, reason: "私聊对方是机器人，不建立跟进" };
    }
    // Rule A: a group bound to the sending subagent keeps that subagent as the
    // owner; automatic follow-up must not hand the group up to the parent.
    if (senderAgentId !== "") {
      const boundToSender = this.store
        .snapshot()
        .groupBindings.some(
          (binding) =>
            binding.enabled &&
            binding.chatId === chatId &&
            binding.targetAgentId === senderAgentId,
        );
      if (boundToSender) targetAgentId = senderAgentId;
    }
    // One active follow-up per conversation and topic.
    const active = this.store
      .snapshot()
      .followups.find(
        (item) => item.chatId === chatId && item.threadId === threadId && item.status === "active",
      );
    // Rule B: a subagent never steals back a follow-up already owned by itself.
    if (active && senderAgentId !== "" && active.targetAgentId === senderAgentId) {
      return { created: false, reason: "已有活跃跟进", id: active.id };
    }
    // Rule C: automatic fallback must not override an explicitly assigned owner.
    if (
      active &&
      active.targetAgentId !== targetAgentId &&
      isExplicitTargetSource(active.targetSource)
    ) {
      this.log(
        `不抢占显式跟进：${chatId} 当前归属 ${active.targetAgentId || "(空)"}（来源 ${active.targetSource}），本次自动跟进目标 ${targetAgentId}`,
      );
      return { created: false, reason: "已有显式跟进，自动跟进不抢占归属", id: active.id };
    }
    // Rule D: same target keeps it; a different one takes over only when the
    // existing active record is itself an automatic fallback. The old record
    // is closed through `watch` and kept in the history.
    const takeover = active && active.targetAgentId !== targetAgentId ? active : undefined;
    if (takeover) {
      this.log(`接管控件：${chatId} 从 ${takeover.targetAgentId || "(空)"} 转到 ${targetAgentId}`);
    }
    if (active && !takeover) return { created: false, reason: "已有活跃跟进", id: active.id };

    try {
      const { followup } = await this.watch({
        chatId,
        threadId,
        targetAgentId,
        targetWorkspaceId: (input.targetWorkspaceId ?? "").trim(),
        targetSource: "auto-send",
      });
      return { created: true, reason: takeover ? "已从其他会话接管跟进" : decision.reason, id: followup.id };
    } catch (error) {
      this.log(`自动建立跟进失败：${chatId}`, error);
      return {
        created: false,
        reason: `自动建立跟进失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * True when every counterpart in a direct chat is a bot or an app. A brand new
   * chat holds only our own message, which is not bot-only and stays followable.
   */
  private async isBotDirectChat(client: LarkClient, chatId: string): Promise<boolean> {
    try {
      const messages = await client.listChatMessages({ chatId, pageSize: 10, order: "desc" });
      const myOpenId = this.store.snapshot().meta.myOpenId.trim();
      const others = messages.filter(
        (message) => message.senderId !== "" && message.senderId !== myOpenId,
      );
      return others.length > 0 && others.every((message) => message.isBot);
    } catch (error) {
      this.log(`判断私聊对方是否为机器人失败：${chatId}`, error);
      return false;
    }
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
    await this.botEvents.sync();
    return {
      ok: found,
      message: found ? "跟进已结束" : "没有找到这条跟进",
      state: await this.state(),
    };
  }

  // A follow-up whose owning session is gone would wake nobody and only time
  // out, so closing the session releases it back to the history.
  async releaseFollowupsOfAgent(agentId: string): Promise<number> {
    const target = agentId.trim();
    if (!target) return 0;
    const now = this.now();
    let released = 0;
    await this.store.update((draft) => {
      for (const item of draft.followups) {
        if (item.targetAgentId !== target || item.status !== "active") continue;
        item.status = "closed";
        item.closedAt = now;
        item.updatedAt = now;
        released += 1;
      }
    });
    if (released === 0) return 0;
    this.log(`持有会话 ${target} 已关闭，释放 ${released} 条跟进`);
    await this.followups.sync();
    await this.botEvents.sync();
    return released;
  }

  async deleteFollowup(id: string): Promise<{ ok: boolean; message: string; state: PublicState }> {
    let found = false;
    await this.store.update((draft) => {
      const before = draft.followups.length;
      draft.followups = draft.followups.filter((item) => item.id !== id);
      found = draft.followups.length !== before;
    });
    await this.followups.sync();
    await this.botEvents.sync();
    return {
      ok: found,
      message: found ? "跟进已删除" : "没有找到这条跟进",
      state: await this.state(),
    };
  }

  /**
   * One active follow-up per conversation (and topic). The same target only
   * refreshes the label; a different target hands over gracefully: the old
   * record is closed and kept in history instead of being overwritten.
   */
  private async ensureFollowups(
    items: readonly InboxItem[],
    targetAgentId: string,
    targetWorkspaceId: string,
  ): Promise<number> {
    const groups = new Map<string, InboxItem[]>();
    for (const item of items) {
      const threadId = item.chatType === "group" ? item.threadId.trim() : "";
      const key = `${item.chatId}\u0000${threadId}`;
      const list = groups.get(key) ?? [];
      list.push(item);
      groups.set(key, list);
    }
    if (groups.size === 0) return 0;

    // Baseline = the dispatched messages plus everything older in the same
    // conversation. Without the history half, the first poll treats every
    // existing message as a fresh reply and dumps days of backlog at once.
    const now = this.now();
    const client = this.clientFor(await this.settings());
    const baselines = new Map<string, string[]>();
    const botBackedByChat = new Map<string, boolean>();
    for (const [key, group] of groups) {
      const [chatId = "", threadId = ""] = key.split("\u0000");
      const first = group[0];
      if (!chatId) continue;
      baselines.set(
        key,
        await this.dispatchBaseline(client, chatId, threadId, group.map((item) => item.messageId)),
      );
      if ((first?.chatType === "group" || threadId !== "") && !botBackedByChat.has(chatId)) {
        const botCheck = await this.getCachedBotInChat(client, chatId, now);
        botBackedByChat.set(chatId, botCheck.inChat);
      }
    }

    let created = 0;
    await this.store.update((draft) => {
      for (const [key, group] of groups) {
        const [chatId = "", threadId = ""] = key.split("\u0000");
        const first = group[0];
        if (!first || !chatId) continue;
        const label = first.chatName || chatId;
        const baseline = baselines.get(key) ?? group.map((item) => item.messageId);
        const botBacked = botBackedByChat.get(chatId) === true;
        const active = draft.followups.find(
          (item) =>
            item.status === "active" && item.chatId === chatId && item.threadId === threadId,
        );
        if (active) {
          if (active.targetAgentId === targetAgentId) {
            if (label) active.label = label;
            active.baselineMessageIds = [
              ...new Set([...active.baselineMessageIds, ...baseline]),
            ].slice(-200);
            if (botBacked) active.botBacked = true;
            active.updatedAt = now;
            continue;
          }
          active.status = "closed";
          active.closedAt = now;
          active.updatedAt = now;
        }
        draft.followups.push({
          id: randomUUID(),
          label,
          chatId,
          chatName: first.chatName,
          chatType: first.chatType,
          threadId,
          baselineMessageIds: baseline,
          seenMessageIds: [],
          targetAgentId,
          targetWorkspaceId,
          targetSource: "inbox-dispatch",
          createdAt: now,
          updatedAt: now,
          lastReplyAt: null,
          replyCount: 0,
          status: "active",
          timeoutNotifiedAt: null,
          closedAt: null,
          botBacked,
        });
        created += 1;
      }
    });
    await this.followups.sync();
    await this.botEvents.sync();
    return created;
  }

  /**
   * Baseline ids for one dispatched conversation: the dispatched messages plus
   * every message at or before the newest of them. History must already count as
   * seen, otherwise the first poll reports the whole conversation as new replies.
   * Any failure falls back to just the dispatched ids, which is the old behavior.
   */
  private async dispatchBaseline(
    client: LarkClient,
    chatId: string,
    threadId: string,
    dispatched: readonly string[],
  ): Promise<string[]> {
    try {
      const history = threadId
        ? await client.listThreadMessages({ threadId, chatId, pageSize: 50, order: "desc" })
        : await client.listChatMessages({ chatId, pageSize: 50, order: "desc" });
      const ids = history
        .filter((message) => (threadId ? message.threadId === threadId : true))
        .map((message) => message.messageId);
      if (ids.length === 0) return [...dispatched];
      // Newest first, so the anchor's index marks where history begins.
      const anchors = dispatched.map((id) => ids.indexOf(id)).filter((index) => index >= 0);
      const fromAnchor = anchors.length === 0 ? [] : ids.slice(Math.min(...anchors));
      return [...new Set([...fromAnchor, ...dispatched])];
    } catch (error) {
      this.log(`建立跟进基线失败：${chatId}`, error);
      return [...dispatched];
    }
  }

  async reopenFollowup(id: string): Promise<{ ok: boolean; message: string; state: PublicState }> {    const now = this.now();
    let found = false;
    await this.store.update((draft) => {
      const target = draft.followups.find((item) => item.id === id);
      if (!target) return;
      found = true;
      if (target.status === "active") return;
      target.status = "active";
      target.timeoutNotifiedAt = null;
      target.closedAt = null;
      target.replyCount = 0;
      // Everything already reported becomes the new baseline, so reopening
      // never re-wakes the agent for old replies.
      target.baselineMessageIds = [
        ...new Set([...target.baselineMessageIds, ...target.seenMessageIds]),
      ].slice(-200);
      target.seenMessageIds = [];
      target.updatedAt = now;
    });
    await this.followups.sync();
    await this.botEvents.sync();
    return {
      ok: found,
      message: found ? "跟进已恢复" : "没有找到这条跟进",
      state: await this.state(),
    };
  }

  async muteChat(
    chatId: string,
    chatName = "",
    durationHours: number | null = 24,
  ): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const id = chatId.trim();
    if (!id) {
      return { ok: false, message: "缺少会话 id", state: await this.state() };
    }
    const now = this.now();
    const hours =
      durationHours === null ? null : Math.min(Math.max(Math.round(durationHours), 1), 720);
    const expiresAt = hours === null ? null : now + hours * 60 * 60 * 1000;
    let name = chatName.trim();
    await this.store.update((draft) => {
      if (!name) {
        name = draft.inboxItems.find((item) => item.chatId === id)?.chatName ?? "";
      }
      const muted: MutedChat = { chatId: id, chatName: name, mutedAt: now, expiresAt };
      draft.mutedChats = [...draft.mutedChats.filter((item) => item.chatId !== id), muted];
    });
    return {
      ok: true,
      message:
        hours === null
          ? `已永久静默 ${name || id}，收件箱不再收集这个会话`
          : `已静默 ${name || id} ${hours} 小时，期间收件箱不再收集这个会话`,
      state: await this.state(),
    };
  }

  async unmuteChat(chatId: string): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const id = chatId.trim();
    let found = false;
    await this.store.update((draft) => {
      const before = draft.mutedChats.length;
      draft.mutedChats = draft.mutedChats.filter((item) => item.chatId !== id);
      found = draft.mutedChats.length !== before;
    });
    return {
      ok: found,
      message: found ? "已取消静默" : "这个会话本来就不在静默列表里",
      state: await this.state(),
    };
  }

  async upsertGroupBinding(input: {
    chatId: string;
    chatName?: string;
    targetAgentId: string;
    enabled?: boolean;
    triggerOnMention?: boolean;
    triggerOnAllMessages?: boolean;
    replyMode?: GroupReplyMode;
  }): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const chatId = input.chatId.trim();
    const targetAgentId = input.targetAgentId.trim();
    if (!chatId || !targetAgentId) {
      return { ok: false, message: "群 id 和目标会话都不能为空", state: await this.state() };
    }
    const now = this.now();
    await this.store.load();
    const existingBinding = this.store.snapshot().groupBindings.find((item) => item.chatId === chatId);
    const nextEnabled = input.enabled ?? existingBinding?.enabled ?? true;
    let name = (input.chatName ?? "").trim();

    // Strict bot-event gate: group bindings only work via zero-quota bot events,
    // so enabling or creating a binding requires the app bot to be in the group.
    if (nextEnabled) {
      const settings = await this.settings();
      const client = this.clientFor(settings, "manual");
      if (typeof client.checkBotInChat === "function") {
        const cached = this.store.snapshot().chatCache[chatId];
        // Re-check live if not previously confirmed inChat, so adding the bot takes effect immediately.
        const check = await this.getCachedBotInChat(client, chatId, now, cached?.botInChat !== true);
        if (!check.inChat) {
          return {
            ok: false,
            message:
              "无法绑定该群：飞书应用机器人尚未加入此群。群绑定仅支持 0 额度的机器人事件推送，请先将机器人拉入该群后再重试。",
            state: await this.state(),
          };
        }
        if (!name && check.chatName) name = check.chatName;
      }
    }

    let created = false;
    await this.store.update((draft) => {
      const existing = draft.groupBindings.find((item) => item.chatId === chatId);
      if (!name) {
        name =
          existing?.chatName ||
          draft.inboxItems.find((item) => item.chatId === chatId)?.chatName ||
          chatId;
      }
      const merged: GroupBinding = {
        id: existing?.id ?? `binding_${randomUUID().slice(0, 8)}`,
        chatId,
        chatName: name,
        targetAgentId,
        enabled: nextEnabled,
        triggerOnMention: input.triggerOnMention ?? existing?.triggerOnMention ?? true,
        triggerOnAllMessages: input.triggerOnAllMessages ?? existing?.triggerOnAllMessages ?? false,
        replyMode: input.replyMode ?? existing?.replyMode ?? "draft_only",
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        lastTriggeredAt: existing?.lastTriggeredAt ?? null,
        triggerCount: existing?.triggerCount ?? 0,
      };
      draft.groupBindings = [
        ...draft.groupBindings.filter((item) => item.chatId !== chatId),
        merged,
      ];
      created = !existing;
    });
    await this.botEvents.sync();
    return {
      ok: true,
      message: created ? `已绑定 ${name || chatId}（机器人事件推送模式，0 API 额度）` : `已更新 ${name || chatId} 的绑定`,
      state: await this.state(),
    };
  }

  async removeGroupBinding(input: {
    chatId?: string;
    id?: string;
  }): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const chatId = (input.chatId ?? "").trim();
    const id = (input.id ?? "").trim();
    if (!chatId && !id) {
      return { ok: false, message: "缺少群 id 或绑定 id", state: await this.state() };
    }
    let removed = false;
    await this.store.update((draft) => {
      const before = draft.groupBindings.length;
      draft.groupBindings = draft.groupBindings.filter(
        (item) => !(chatId ? item.chatId === chatId : item.id === id),
      );
      removed = draft.groupBindings.length !== before;
    });
    await this.botEvents.sync();
    return {
      ok: removed,
      message: removed ? "已解除群绑定" : "没有找到对应的群绑定",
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
      .sort(compareInboxItems);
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
    alsoFollowup = false,
  ): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const items = await this.itemsFor(messageIds);
    if (items.length === 0) {
      return { ok: false, message: "没有找到选中的消息", state: await this.state() };
    }
    const ownerName = this.store.snapshot().meta.myName;
    await this.waker.wake(agentId, buildDispatchPrompt(items, ownerName));
    await this.markDispatched(items, agentId);
    const followups = alsoFollowup
      ? await this.ensureFollowups(items, agentId, "")
      : 0;
    return {
      ok: true,
      message:
        followups > 0
          ? `已把 ${items.length} 条消息交给会话 ${agentId}，并建立 ${followups} 条后续跟进`
          : `已把 ${items.length} 条消息交给会话 ${agentId}`,
      state: await this.state(),
    };
  }

  async dispatchToNewAgent(
    messageIds: readonly string[],
    workspaceId: string,
    provider: string,
    alsoFollowup = false,
  ): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const api = this.getPaseo();
    if (!api) {
      return { ok: false, message: "Paseo 会话未连接", state: await this.state() };
    }
    const items = await this.itemsFor(messageIds);
    if (items.length === 0) {
      return { ok: false, message: "没有找到选中的消息", state: await this.state() };
    }
    const ownerName = this.store.snapshot().meta.myName;
    const created = await createAgentInWorkspace(api, {
      workspaceId,
      provider,
      prompt: buildDispatchPrompt(items, ownerName),
      title: `飞书收件箱：${items.length} 条消息`,
    });
    await this.markDispatched(items, created.agentId);
    const followups = alsoFollowup
      ? await this.ensureFollowups(items, created.agentId, workspaceId)
      : 0;
    return {
      ok: true,
      message:
        followups > 0
          ? `已新建会话 ${created.agentId}（${created.provider}）处理 ${items.length} 条消息，并建立 ${followups} 条后续跟进`
          : `已新建会话 ${created.agentId}（${created.provider}）处理 ${items.length} 条消息`,
      state: await this.state(),
    };
  }

  /**
   * The sessions the user can hand an inbox message to: everything the daemon
   * knows about, newest activity first. Closed sessions are included on purpose
   * — sending to one resumes it, and that is where most of the history lives.
   * The plugin's own agent snapshot is not used because it can be narrower than
   * the daemon's list.
   */
  async listAgentTargets(options: ListAgentTargetsOptions = {}): Promise<AgentTargets> {
    const includeSubagents = options.includeSubagents === true;
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? AGENT_TARGET_PAGE_LIMIT), 1), 500);
    const api = this.getPaseo();
    if (!api) {
      return {
        targets: [],
        warnings: ["Paseo 会话未连接，暂时读不到会话列表"],
        total: 0,
        hiddenSubagents: 0,
      };
    }
    try {
      const collected: PublicAgentTarget[] = [];
      let hiddenSubagents = 0;
      let cursor: string | null = null;
      for (let page = 0; page < AGENT_TARGET_MAX_PAGES; page += 1) {
        const result = await api.agents.list({
          filter: { includeArchived: false, includeBackground: false },
          sort: [{ key: "updated_at", direction: "desc" }],
          page: cursor
            ? { limit: AGENT_TARGET_PAGE_LIMIT, cursor }
            : { limit: AGENT_TARGET_PAGE_LIMIT },
        });
        const entries = Array.isArray(result?.entries) ? result.entries : [];
        for (const entry of entries) {
          const target = toAgentTarget(entry);
          if (!target) continue;
          if (target.parentAgentId !== "" && !includeSubagents) {
            hiddenSubagents += 1;
            continue;
          }
          collected.push(target);
        }
        const info = result?.pageInfo as
          | { hasMore?: unknown; nextCursor?: unknown }
          | undefined;
        const next = typeof info?.nextCursor === "string" ? info.nextCursor : "";
        if (info?.hasMore !== true || next === "") break;
        if (collected.length >= limit) break;
        cursor = next;
      }
      return {
        targets: collected.slice(0, limit),
        warnings: [],
        total: collected.length,
        hiddenSubagents,
      };
    } catch (error) {
      this.log("读取 Paseo 会话列表失败", error);
      return {
        targets: [],
        warnings: ["读取 Paseo 会话列表失败"],
        total: 0,
        hiddenSubagents: 0,
      };
    }
  }

  /**
   * Reads the daemon config and provider snapshot so the UI can offer profiles and
   * models without the user copying ids around. Every failure degrades to a warning.
   */
  async listTriageOptions(): Promise<TriageOptions> {
    const profiles: PublicTriageProfile[] = [];
    const providers: PublicTriageProvider[] = [];
    const warnings: string[] = [];
    const api = this.getPaseo();
    if (!api) {
      return {
        profiles,
        providers,
        warnings: ["Paseo 会话未连接，暂时读不到本机智能体模板与模型"],
      };
    }

    try {
      const result = await api.config.get();
      const raw = (result?.config as { agentProfiles?: unknown } | undefined)?.agentProfiles;
      if (Array.isArray(raw)) {
        for (const entry of raw) {
          const profile = toTriageProfile(entry);
          if (profile) profiles.push(profile);
        }
      } else if (raw !== undefined) {
        warnings.push("智能体模板结构无法识别，已跳过");
      }
    } catch (error) {
      warnings.push("读取 Paseo 智能体模板失败");
      this.log("读取 Paseo 智能体模板失败", error);
    }

    try {
      const snapshot = await api.providers.snapshot();
      const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
      for (const entry of entries) {
        const provider = toTriageProvider(entry);
        if (provider) providers.push(provider);
      }
    } catch (error) {
      warnings.push("读取 Paseo 提供方与模型失败");
      this.log("读取 Paseo 提供方与模型失败", error);
    }

    return { profiles, providers, warnings };
  }

  private async firstWorkspaceId(api: PaseoApiLike): Promise<string> {
    try {
      const list = await api.workspaces.list();
      const entries = Array.isArray(list?.entries) ? list.entries : [];
      for (const entry of entries) {
        const id = text((entry as { id?: unknown } | null)?.id);
        if (id) return id;
      }
    } catch (error) {
      this.log("读取 Paseo 工作区失败", error);
    }
    return "";
  }

  /**
   * Starts a dedicated triage session: profile first, then an explicit provider and
   * model. It never touches the sessions used later for handling the messages.
   */
  private async startTriageSession(
    prompt: string,
    request: TriageRequest,
  ): Promise<{ agentId: string; provider: string; model: string; profileName: string }> {
    const settings = await this.settings();
    const api = this.getPaseo();
    if (!api) throw new Error("Paseo 会话未连接");

    const explicitProfile = text(request.profileId);
    const explicitModelChoice = Boolean(text(request.provider) || text(request.model));
    const profileId = explicitProfile || (explicitModelChoice ? "" : settings.triageProfileId.trim());
    let profile: PublicTriageProfile | null = null;
    if (profileId) {
      const options = await this.listTriageOptions();
      profile = options.profiles.find((entry) => entry.id === profileId) ?? null;
      if (!profile) throw new Error(`找不到智能体模板 ${profileId}，请重新选择`);
    }

    const provider = (
      profile?.provider ||
      text(request.provider) ||
      (explicitModelChoice ? "" : settings.triageProvider)
    ).trim();
    const model = (
      profile?.model ||
      text(request.model) ||
      (explicitModelChoice ? "" : settings.triageModel)
    ).trim();

    const requestedWorkspace =
      text(request.workspaceId) || settings.inboxAutoTriageWorkspaceId.trim();
    const workspaceId = requestedWorkspace || (await this.firstWorkspaceId(api));
    if (!workspaceId) throw new Error("还没有可用的 Paseo 工作区，请先创建一个");

    const created = await createAgentInWorkspace(api, {
      workspaceId,
      provider,
      model,
      modeId: profile?.modeId ?? "",
      thinkingOptionId: profile?.thinkingOptionId ?? "",
      systemPrompt: profile?.systemPrompt ?? "",
      prompt,
      title: profile?.name ? `飞书待办梳理（${profile.name}）` : "飞书待办梳理",
    });

    return {
      agentId: created.agentId,
      provider: created.provider,
      model,
      profileName: profile?.name ?? "",
    };
  }

  async runTriage(
    options: TriageRequest = {},
  ): Promise<{ ok: boolean; message: string; state: PublicState }> {
    const settings = await this.settings();
    const items = await this.inboxItems("new");
    const high = items.filter((item) => item.priority === "high");
    const target = high.length > 0 ? high : items;
    if (target.length === 0) {
      return { ok: false, message: "收件箱里没有待处理消息", state: await this.state() };
    }

    const prompt = buildTriagePrompt(target);
    const hasExplicitSessionOverride = Boolean(
      text(options.profileId) || text(options.provider) || text(options.model),
    );
    const requestedAgentId =
      text(options.agentId) ||
      (hasExplicitSessionOverride ? "" : settings.inboxAutoTriageTargetAgentId.trim());

    if (requestedAgentId) {
      await this.waker.wake(requestedAgentId, prompt);
      return {
        ok: true,
        message: `已请会话 ${requestedAgentId} 梳理 ${target.length} 条消息`,
        state: await this.state(),
      };
    }

    const hasTarget = Boolean(
      text(options.profileId) ||
        settings.triageProfileId.trim() ||
        text(options.provider) ||
        settings.triageProvider.trim() ||
        text(options.model) ||
        settings.triageModel.trim() ||
        text(options.workspaceId) ||
        settings.inboxAutoTriageWorkspaceId.trim(),
    );
    if (!hasTarget) {
      return {
        ok: false,
        message: "还没有选择待办梳理的会话、智能体模板或模型，请挑一个后再试",
        state: await this.state(),
      };
    }

    try {
      const created = await this.startTriageSession(prompt, options);
      const flavor = [
        created.provider + (created.model ? ` / ${created.model}` : ""),
        created.profileName ? `模板 ${created.profileName}` : "",
      ]
        .filter(Boolean)
        .join("，");
      return {
        ok: true,
        message: `已新建梳理会话 ${created.agentId}（${flavor}）梳理 ${target.length} 条消息`,
        state: await this.state(),
      };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        state: await this.state(),
      };
    }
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
