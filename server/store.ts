import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ApiCallMethod,
  ApiCallSource,
  ApiDailyTotal,
  ApiMetricsState,
  ChatCacheEntry,
  ChatKind,
  FeishuFollowup,
  FollowupStatus,
  GroupBinding,
  GroupReplyMode,
  InboxItem,
  InboxPriority,
  InboxStatus,
  MutedChat,
  StoredState,
} from "../shared/types.ts";

export const PLUGIN_ID = "paseo-feishu-followup";

const SEEN_MESSAGE_LIMIT = 3000;

const FOLLOWUP_STATUSES: readonly FollowupStatus[] = ["active", "timed_out", "closed"];
const INBOX_STATUSES: readonly InboxStatus[] = ["new", "done", "ignored"];
const PRIORITIES: readonly InboxPriority[] = ["high", "medium", "low"];
const CHAT_KINDS: readonly ChatKind[] = ["p2p", "group", "unknown"];
const REPLY_MODES: readonly GroupReplyMode[] = ["draft_only", "agent_can_reply"];

export function resolveStateFile(env: NodeJS.ProcessEnv = process.env): string {
  const home = (env.PASEO_HOME ?? "").trim() || join(homedir(), ".paseo");
  return join(home, "plugin-data", PLUGIN_ID, "state.json");
}

export function createEmptyApiMetrics(date = ""): ApiMetricsState {
  return {
    date,
    todayTotal: 0,
    bySource: { inbox: 0, followup: 0, manual: 0, other: 0 },
    byMethod: { search: 0, mget: 0, listChat: 0, listThread: 0, chatInfo: 0, botCheck: 0 },
    lastQuotaErrorAt: null,
    recentDays: [],
  };
}

export function createEmptyState(): StoredState {
  return {
    version: 1,
    followups: [],
    inboxItems: [],
    seenMessageIds: [],
    cursors: {},
    mutedChats: [],
    groupBindings: [],
    chatCache: {},
    apiMetrics: createEmptyApiMetrics(),
    meta: { myOpenId: "", myName: "", updatedAt: 0 },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOf(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function numberOf(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function coerceFollowup(value: unknown): FeishuFollowup | null {
  if (!isRecord(value)) return null;
  const id = stringOf(value.id);
  const chatId = stringOf(value.chatId);
  if (!id || !chatId) return null;
  return {
    id,
    label: stringOf(value.label, chatId),
    chatId,
    chatName: stringOf(value.chatName),
    chatType: oneOf(value.chatType, CHAT_KINDS, "unknown"),
    threadId: stringOf(value.threadId),
    baselineMessageIds: stringList(value.baselineMessageIds),
    seenMessageIds: stringList(value.seenMessageIds),
    targetAgentId: stringOf(value.targetAgentId),
    targetWorkspaceId: stringOf(value.targetWorkspaceId),
    targetSource: stringOf(value.targetSource),
    createdAt: numberOf(value.createdAt),
    updatedAt: numberOf(value.updatedAt),
    lastReplyAt: nullableNumber(value.lastReplyAt),
    replyCount: numberOf(value.replyCount),
    status: oneOf(value.status, FOLLOWUP_STATUSES, "closed"),
    timeoutNotifiedAt: nullableNumber(value.timeoutNotifiedAt),
    closedAt: nullableNumber(value.closedAt),
    botBacked: value.botBacked === true,
  };
}

function coerceInboxItem(value: unknown): InboxItem | null {
  if (!isRecord(value)) return null;
  const messageId = stringOf(value.messageId);
  if (!messageId) return null;
  return {
    messageId,
    chatId: stringOf(value.chatId),
    chatType: oneOf(value.chatType, CHAT_KINDS, "unknown"),
    chatName: stringOf(value.chatName),
    threadId: stringOf(value.threadId),
    senderId: stringOf(value.senderId),
    senderName: stringOf(value.senderName),
    content: stringOf(value.content),
    createTime: stringOf(value.createTime),
    seenAt: numberOf(value.seenAt),
    priority: oneOf(value.priority, PRIORITIES, "medium"),
    status: oneOf(value.status, INBOX_STATUSES, "new"),
    isMention: value.isMention === true,
    appLink: stringOf(value.appLink),
    ...(typeof value.msgType === "string" && value.msgType.trim() !== ""
      ? { msgType: value.msgType.trim() }
      : {}),
    ...(typeof value.position === "number" &&
    Number.isSafeInteger(value.position) &&
    value.position >= 0
      ? { position: value.position }
      : {}),
    dispatchedAt: nullableNumber(value.dispatchedAt),
    dispatchedAgentId: stringOf(value.dispatchedAgentId),
    triagedAt: nullableNumber(value.triagedAt),
  };
}

function coerceMutedChat(value: unknown): MutedChat | null {
  if (!isRecord(value)) return null;
  const chatId = stringOf(value.chatId);
  if (!chatId) return null;
  return {
    chatId,
    chatName: stringOf(value.chatName),
    mutedAt: numberOf(value.mutedAt),
    expiresAt: nullableNumber(value.expiresAt),
  };
}

function coerceGroupBinding(value: unknown): GroupBinding | null {
  if (!isRecord(value)) return null;
  const chatId = stringOf(value.chatId);
  const targetAgentId = stringOf(value.targetAgentId);
  if (!chatId || !targetAgentId) return null;
  const id = stringOf(value.id) || `binding_${chatId}`;
  return {
    id,
    chatId,
    chatName: stringOf(value.chatName),
    targetAgentId,
    enabled: value.enabled !== false,
    triggerOnMention: value.triggerOnMention !== false,
    triggerOnAllMessages: value.triggerOnAllMessages === true,
    replyMode: oneOf(value.replyMode, REPLY_MODES, "draft_only"),
    createdAt: numberOf(value.createdAt),
    updatedAt: numberOf(value.updatedAt),
    lastTriggeredAt: nullableNumber(value.lastTriggeredAt),
    triggerCount: numberOf(value.triggerCount),
  };
}

/** Keeps the first binding per chat so a hand edited state file cannot double trigger. */
function dedupeBindings(bindings: GroupBinding[]): GroupBinding[] {
  const seen = new Set<string>();
  return bindings.filter((binding) => {
    if (seen.has(binding.chatId)) return false;
    seen.add(binding.chatId);
    return true;
  });
}

function coerceChatCache(value: unknown): Record<string, ChatCacheEntry> {
  if (!isRecord(value)) return {};
  const entries: Array<[string, ChatCacheEntry]> = [];
  for (const [chatId, raw] of Object.entries(value)) {
    if (!chatId || !isRecord(raw)) continue;
    entries.push([
      chatId,
      {
        name: stringOf(raw.name),
        chatMode: stringOf(raw.chatMode),
        groupMessageType: stringOf(raw.groupMessageType),
        cachedAt: numberOf(raw.cachedAt),
        ...(typeof raw.botInChat === "boolean" ? { botInChat: raw.botInChat } : {}),
        ...(typeof raw.botCheckedAt === "number" && Number.isFinite(raw.botCheckedAt)
          ? { botCheckedAt: raw.botCheckedAt }
          : {}),
      },
    ]);
  }
  entries.sort((left, right) => right[1].cachedAt - left[1].cachedAt);
  const result: Record<string, ChatCacheEntry> = {};
  for (const [chatId, entry] of entries.slice(0, 500)) {
    result[chatId] = entry;
  }
  return result;
}

function coerceApiMetrics(value: unknown): ApiMetricsState {
  if (!isRecord(value)) return createEmptyApiMetrics();
  const bySourceRaw = isRecord(value.bySource) ? value.bySource : {};
  const byMethodRaw = isRecord(value.byMethod) ? value.byMethod : {};
  const recentDays: ApiDailyTotal[] = Array.isArray(value.recentDays)
    ? value.recentDays
        .filter((entry): entry is Record<string, unknown> => isRecord(entry))
        .map((entry) => ({
          date: stringOf(entry.date),
          total: Math.max(0, Math.round(numberOf(entry.total))),
        }))
        .filter((entry) => entry.date !== "")
        .slice(-14)
    : [];
  const countOf = (source: Record<string, unknown>, key: string) =>
    Math.max(0, Math.round(numberOf(source[key])));
  const bySource: Record<ApiCallSource, number> = {
    inbox: countOf(bySourceRaw, "inbox"),
    followup: countOf(bySourceRaw, "followup"),
    manual: countOf(bySourceRaw, "manual"),
    other: countOf(bySourceRaw, "other"),
  };
  const byMethod: Record<ApiCallMethod, number> = {
    search: countOf(byMethodRaw, "search"),
    mget: countOf(byMethodRaw, "mget"),
    listChat: countOf(byMethodRaw, "listChat"),
    listThread: countOf(byMethodRaw, "listThread"),
    chatInfo: countOf(byMethodRaw, "chatInfo"),
    botCheck: countOf(byMethodRaw, "botCheck"),
  };
  return {
    date: stringOf(value.date),
    todayTotal: Math.max(0, Math.round(numberOf(value.todayTotal))),
    bySource,
    byMethod,
    lastQuotaErrorAt: nullableNumber(value.lastQuotaErrorAt),
    recentDays,
  };
}

export function coerceState(value: unknown): StoredState {
  if (!isRecord(value)) return createEmptyState();
  const cursors: Record<string, number> = {};
  if (isRecord(value.cursors)) {
    for (const [key, entry] of Object.entries(value.cursors)) {
      if (typeof entry === "number" && Number.isFinite(entry)) cursors[key] = entry;
    }
  }
  const meta = isRecord(value.meta) ? value.meta : {};
  return {
    version: 1,
    followups: Array.isArray(value.followups)
      ? value.followups.map(coerceFollowup).filter((item): item is FeishuFollowup => item !== null)
      : [],
    inboxItems: Array.isArray(value.inboxItems)
      ? value.inboxItems.map(coerceInboxItem).filter((item): item is InboxItem => item !== null)
      : [],
    seenMessageIds: stringList(value.seenMessageIds).slice(-SEEN_MESSAGE_LIMIT),
    cursors,
    mutedChats: Array.isArray(value.mutedChats)
      ? value.mutedChats
          .map(coerceMutedChat)
          .filter((item): item is MutedChat => item !== null)
      : [],
    groupBindings: dedupeBindings(
      Array.isArray(value.groupBindings)
        ? value.groupBindings
            .map(coerceGroupBinding)
            .filter((item): item is GroupBinding => item !== null)
        : [],
    ),
    chatCache: coerceChatCache(value.chatCache),
    apiMetrics: coerceApiMetrics(value.apiMetrics),
    meta: {
      myOpenId: stringOf(meta.myOpenId),
      myName: stringOf(meta.myName),
      updatedAt: numberOf(meta.updatedAt),
    },
  };
}

/** Removes inbox entries older than the retention window. */
export function pruneInboxItems(items: readonly InboxItem[], retentionDays: number, now: number): InboxItem[] {
  const days = Math.min(Math.max(Math.round(retentionDays), 1), 90);
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  return items.filter((item) => item.seenAt >= cutoff);
}

/** Drops mutes whose window has passed. `null` expiresAt means permanent. */
export function pruneMutedChats(items: readonly MutedChat[], now: number): MutedChat[] {
  return items.filter((item) => item.expiresAt === null || item.expiresAt > now);
}

export function pruneSeenMessageIds(ids: readonly string[], limit = SEEN_MESSAGE_LIMIT): string[] {
  const unique = [...new Set(ids.filter(Boolean))];
  return unique.slice(Math.max(0, unique.length - limit));
}

export interface PruneFollowupsOptions {
  coldAfterMs?: number;
  retentionMs?: number;
  maxClosed?: number;
}

const FOLLOWUP_COLD_AFTER_MS = 24 * 60 * 60 * 1000;
const FOLLOWUP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const FOLLOWUP_MAX_CLOSED = 200;

function followupEndedAt(item: FeishuFollowup): number {
  for (const candidate of [item.closedAt, item.updatedAt, item.createdAt]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
  }
  // No usable timestamp means the oldest possible history (never pressure a
  // recent record, only the maxClosed cap can trim it).
  return 0;
}

/**
 * Bounds historical follow-ups: active records are always kept untouched;
 * ended records past retention are removed, warm/cold ended records lose their
 * large id arrays, and only the newest maxClosed ended records survive.
 */
export function pruneFollowups(
  followups: readonly FeishuFollowup[],
  now: number,
  options: PruneFollowupsOptions = {},
): FeishuFollowup[] {
  const coldAfterMs = options.coldAfterMs ?? FOLLOWUP_COLD_AFTER_MS;
  const retentionMs = options.retentionMs ?? FOLLOWUP_RETENTION_MS;
  const maxClosed = Math.max(0, Math.floor(options.maxClosed ?? FOLLOWUP_MAX_CLOSED));

  const ended: Array<{ index: number; endedAt: number }> = [];
  const staged: Array<FeishuFollowup | null> = followups.map((item, index) => {
    if (item.status === "active") return item;
    const endedAt = followupEndedAt(item);
    if (now > 0 && endedAt > 0 && now - endedAt > retentionMs) return null;
    ended.push({ index, endedAt });
    if (now > 0 && endedAt > 0 && now - endedAt > coldAfterMs) {
      return { ...item, baselineMessageIds: [], seenMessageIds: [] };
    }
    return item;
  });

  let keepClosed = new Set<number>();
  if (ended.length <= maxClosed) {
    keepClosed = new Set(ended.map((entry) => entry.index));
  } else {
    const newest = [...ended]
      .sort((left, right) => right.endedAt - left.endedAt || left.index - right.index)
      .slice(0, maxClosed);
    keepClosed = new Set(newest.map((entry) => entry.index));
  }

  return staged.filter((item, index): item is FeishuFollowup => {
    if (item === null) return false;
    return item.status === "active" || keepClosed.has(index);
  });
}

export class FeishuStore {
  private data: StoredState = createEmptyState();
  private loaded = false;
  private writes: Promise<void> = Promise.resolve();
  private updates: Promise<void> = Promise.resolve();

  private readonly file: string;
  private readonly now: () => number;

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
  }

  get filePath(): string {
    return this.file;
  }

  async load(): Promise<StoredState> {
    if (this.loaded) return this.snapshot();
    this.loaded = true;
    try {
      const text = await readFile(this.file, "utf8");
      this.data = coerceState(JSON.parse(text));
    } catch {
      this.data = createEmptyState();
    }
    return this.snapshot();
  }

  /** The loaded state. Call `load()` first. */
  snapshot(): StoredState {
    return structuredClone(this.data);
  }

  async update(mutator: (draft: StoredState) => void): Promise<StoredState> {
    const task = this.updates.then(
      () => this.applyUpdate(mutator),
      () => this.applyUpdate(mutator),
    );
    this.updates = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /** Runs read-modify-write steps one at a time so two pollers never drop each other's changes. */
  private async applyUpdate(mutator: (draft: StoredState) => void): Promise<StoredState> {
    await this.load();
    const draft = structuredClone(this.data);
    mutator(draft);
    const now = this.now();
    draft.followups = pruneFollowups(draft.followups, now);
    draft.meta.updatedAt = now;
    this.data = coerceState(draft);
    await this.persist();
    return this.snapshot();
  }

  private persist(): Promise<void> {
    const payload = `${JSON.stringify(this.data, null, 2)}\n`;
    const target = this.file;
    this.writes = this.writes.then(async () => {
      await mkdir(dirname(target), { recursive: true });
      const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temporary, payload, { encoding: "utf8", mode: 0o600 });
      await rename(temporary, target);
    });
    return this.writes;
  }
}
