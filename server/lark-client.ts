import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolveLarkInvocation } from "./lark-command.ts";
import type { ApiCallMethod, ChatKind, RawLarkMessage } from "../shared/types.ts";

/**
 * A thin, read-only wrapper over the official `lark-cli`.
 *
 * Every call runs through `execFile` with an argument array, so no shell ever
 * parses a chat name, a search query or a profile name. The plugin never sends
 * a Feishu message itself: only reads.
 */

export interface LarkRunnerResult {
  stdout: string;
  stderr: string;
}

export type LarkRunner = (
  command: string,
  args: readonly string[],
  options: { timeoutMs: number },
) => Promise<LarkRunnerResult>;

export const DEFAULT_LARK_TIMEOUT_MS = 25_000;

/** How long the bot joined-chat list is reused before listing chats again. */
export const BOT_CHAT_LIST_TTL_MS = 5 * 60 * 1000;

export type LarkCliErrorCode = "spawn" | "exec" | "timeout" | "quota";

/** True when Feishu rejected the call because the tenant's monthly API quota is exhausted. */
export function isQuotaExceededError(error: unknown): boolean {
  if (error instanceof LarkCliError && error.code === "quota") return true;
  const text = error instanceof Error ? error.message : String(error ?? "");
  return /99991403|quota has been exceeded|API call quota/i.test(text);
}

/** A failed `lark-cli` call, classified so the UI can tell a path problem from a login problem. */
export class LarkCliError extends Error {
  readonly code: LarkCliErrorCode;

  constructor(message: string, code: LarkCliErrorCode) {
    super(message);
    this.name = "LarkCliError";
    this.code = code;
  }
}

export interface ExecFileRunnerOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fileExists?: (path: string) => boolean;
  readTextFile?: (path: string) => string | null;
  execPath?: string;
  /** Only for tests: lets a fake record what would have been spawned. */
  execFileFn?: typeof execFile;
}

export function createExecFileRunner(options: ExecFileRunnerOptions = {}): LarkRunner {
  const resolveOptions = {
    platform: options.platform ?? process.platform,
    env: options.env ?? process.env,
    fileExists: options.fileExists ?? ((path: string) => existsSync(path)),
    readTextFile:
      options.readTextFile ??
      ((path: string) => {
        try {
          return readFileSync(path, "utf8");
        } catch {
          return null;
        }
      }),
    execPath: options.execPath ?? process.execPath,
  };
  const spawnFile = options.execFileFn ?? execFile;

  return (command, args, callOptions) =>
    new Promise((resolve, reject) => {
      let invocation;
      try {
        // Also throws LarkCommandError with an actionable message on Windows.
        invocation = resolveLarkInvocation(command, resolveOptions);
      } catch (error) {
        reject(error);
        return;
      }
      spawnFile(
        invocation.command,
        [...invocation.prefixArgs, ...args],
        {
          timeout: callOptions.timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          encoding: "utf8",
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error) {
            const original = error as NodeJS.ErrnoException & { killed?: boolean };
            const timedOut = original.killed === true || original.name === "AbortError";
            const spawnFailed = original.code === "ENOENT" || original.code === "EINVAL";
            const detail = String(stderr ?? "").trim() || original.message;
            if (spawnFailed) {
              reject(
                new LarkCliError(
                  `找不到可执行的 lark-cli（尝试运行 ${invocation.command}，${original.code}）：${detail.slice(0, 600)}`,
                  "spawn",
                ),
              );
              return;
            }
            if (timedOut) {
              reject(new LarkCliError(`${invocation.command} 执行超时：${detail.slice(0, 600)}`, "timeout"));
              return;
            }
            reject(new LarkCliError(`${invocation.command} failed: ${detail.slice(0, 600)}`, "exec"));
            return;
          }
          resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        },
      );
    });
}

export interface ApiCallEvent {
  method: ApiCallMethod;
  count: number;
  quotaExceeded?: boolean;
  /** True when the call completed without throwing; any success clears a quota error. */
  succeeded?: boolean;
}

export interface LarkClientConfig {
  cliPath: string;
  /** Empty means the call carries no `--profile` and lark-cli uses its default profile. */
  profile: string;
  runner?: LarkRunner;
  timeoutMs?: number;
  /** Optional hook invoked whenever a quota-bearing Feishu OpenAPI call is made. */
  onApiCall?: (event: ApiCallEvent) => void;
}

export interface LarkIdentity {
  profile: string;
  appId: string;
  brand: string;
  identity: string;
  tokenStatus: string;
  userName: string;
  openId: string;
  /** Whether the CLI reports this identity as usable right now. */
  available: boolean;
  identitySource: string;
  defaultAs: string;
  /** The CLI's own one-line status, kept verbatim for diagnostics. */
  message: string;
  hint: string;
  profileSource: string;
}

export interface ListChatMessagesInput {
  chatId?: string;
  userId?: string;
  startTime?: number;
  endTime?: number;
  pageSize?: number;
  order?: "asc" | "desc";
}

export interface SearchMessagesInput {
  query?: string;
  chatIds?: readonly string[];
  chatType?: "p2p" | "group";
  isAtMe?: boolean;
  startTime?: number;
  endTime?: number;
  pageSize?: number;
  excludeBotSender?: boolean;
}

export interface BotChatCheckResult {
  inChat: boolean;
  chatName: string;
  reason: string;
}

export interface ListThreadMessagesInput {
  threadId: string;
  /** Fallback for replies that omit chat_id; the thread endpoint usually includes it. */
  chatId?: string;
  pageSize?: number;
  order?: "asc" | "desc";
}

export interface LarkChatInfo {
  /** `p2p`, `group` or `topic`, as lark-cli reports it. */
  chatMode: string;
  name: string;
  /** `thread` for a topic group; empty when the CLI omits it. */
  groupMessageType: string;
}

export interface LarkClient {
  whoami(): Promise<LarkIdentity>;
  /** Runs `whoami` without `--as`, showing which identity the CLI defaults to (usually the bot). */
  autoIdentity(): Promise<LarkIdentity>;
  /** Basic chat facts: private chat vs group, group name and topic mode. */
  getChatInfo(chatId: string): Promise<LarkChatInfo>;
  /** Message details by id, used to resolve which chat a sent message landed in. */
  getMessages(messageIds: readonly string[]): Promise<RawLarkMessage[]>;
  listChatMessages(input: ListChatMessagesInput): Promise<RawLarkMessage[]>;
  /**
   * Reads a topic thread. A chat listing only returns the root post for topic groups,
   * so thread follow-ups must read the thread itself to see replies.
   */
  listThreadMessages(input: ListThreadMessagesInput): Promise<RawLarkMessage[]>;
  searchMessages(input: SearchMessagesInput): Promise<RawLarkMessage[]>;
  /**
   * Low-cost raw search: calls `POST /open-apis/im/v1/messages/search` directly
   * and returns only `message_id[]`, skipping automatic `mget` and `chats/batch_query`.
   */
  searchMessageIds?(input: SearchMessagesInput): Promise<string[]>;
  /**
   * Verifies that the app bot is a member of `chatId` by listing the chats the
   * bot has joined (`im +chat-list --as bot`), required for zero-quota
   * `im.message.receive_v1` event delivery. `im chats get --as bot` returns a
   * redacted shell with ok: true even for chats the bot is not in, so it cannot
   * be trusted for membership. The joined-chat list is cached for 5 minutes;
   * pass `forceRefresh: true` to bypass that cache.
   */
  checkBotInChat?(
    chatId: string,
    options?: { forceRefresh?: boolean },
  ): Promise<BotChatCheckResult>;
  /** Returns null when the read-status endpoint is unavailable; callers must not depend on it. */
  getMessagesReadStatus(messageIds: readonly string[]): Promise<Map<string, boolean> | null>;
}

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** ISO 8601 with the machine's local offset, the format lark-cli accepts for search windows. */
export function formatLarkTime(epochMs: number): string {
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid timestamp: ${epochMs}`);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${offset}`
  );
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("lark-cli returned no output");
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        // fall through to the shared error below
      }
    }
    throw new Error(`lark-cli returned non-JSON output: ${trimmed.slice(0, 200)}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function readString(source: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function unwrapEnvelope(parsed: unknown): unknown {
  if (!isRecord(parsed)) return parsed;
  if (parsed.ok === false) {
    const error = isRecord(parsed.error) ? parsed.error : {};
    const code = typeof error.code === "number" ? error.code : 0;
    const message = readString(error, "message", "msg");
    if (code === 99991403 || /99991403|quota has been exceeded/i.test(message)) {
      throw new LarkCliError(
        message || "飞书企业本月 API 调用额度已用尽（99991403）",
        "quota",
      );
    }
    throw new Error(message || "lark-cli reported a failed call");
  }
  return "data" in parsed ? parsed.data : parsed;
}

function senderOf(raw: Record<string, unknown>): Record<string, unknown> {
  return isRecord(raw.sender) ? raw.sender : {};
}

export function normalizeChatKind(raw: string | undefined, fallback: ChatKind = "unknown"): ChatKind {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "p2p" || value === "group") return value;
  return fallback;
}

function parsePositionValue(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const numeric = Number(trimmed);
    return Number.isSafeInteger(numeric) ? numeric : undefined;
  }
  return undefined;
}

/**
 * Extracts the per-chat monotonic message position from a raw message payload,
 * falling back to the `position` query parameter of the app link.
 */
export function parseMessagePosition(raw: unknown, appLink: string): number | undefined {
  if (isRecord(raw)) {
    for (const key of ["message_position", "messagePosition", "position"]) {
      const parsed = parsePositionValue(raw[key]);
      if (parsed !== undefined) return parsed;
    }
  }
  const link = appLink.trim();
  if (!link) return undefined;
  try {
    const parsed = parsePositionValue(new URL(link, "https://feishu.invalid").searchParams.get("position"));
    if (parsed !== undefined) return parsed;
  } catch {
    // Fall through to the query-string scan for malformed links.
  }
  const match = /[?&#]position=(\d+)(?:[&#]|$)/.exec(link);
  if (!match) return undefined;
  const numeric = Number(match[1]);
  return Number.isSafeInteger(numeric) ? numeric : undefined;
}

export function normalizeMessage(raw: unknown, chatTypeHint: ChatKind = "unknown"): RawLarkMessage | null {
  if (!isRecord(raw)) return null;
  const messageId = readString(raw, "message_id", "messageId", "id");
  if (!messageId) return null;
  const sender = senderOf(raw);
  const senderType = readString(sender, "sender_type", "senderType");
  const isAgent = sender.is_agent === true;
  const chatId = readString(raw, "chat_id", "chatId");
  const threadId = readString(raw, "thread_id", "threadId");
  const chatType = normalizeChatKind(readString(raw, "chat_type", "chatType"), chatTypeHint);
  const appLink = readString(raw, "message_app_link", "app_link", "appLink");
  const position = parseMessagePosition(raw, appLink);

  return {
    messageId,
    chatId,
    chatType,
    chatName: readString(raw, "chat_name", "chatName", "chat_partner"),
    senderId: readString(sender, "id", "open_id", "openId", "user_id"),
    senderName: readString(sender, "name", "sender_name", "userName"),
    senderType,
    isBot: isAgent || (senderType !== "" && senderType !== "user"),
    content: textOf(raw.content ?? raw.text ?? "").trim(),
    msgType: readString(raw, "msg_type", "msgType"),
    createTime: readString(raw, "create_time", "createTime"),
    threadId,
    deleted: raw.deleted === true,
    appLink,
    ...(position !== undefined ? { position } : {}),
  };
}

/** Flattens `thread_replies`, which lark-cli nests inside a thread root message. */
export function normalizeMessages(value: unknown, chatTypeHint: ChatKind = "unknown"): RawLarkMessage[] {
  const list = Array.isArray(value) ? value : [];
  const result: RawLarkMessage[] = [];
  const visit = (item: unknown) => {
    const message = normalizeMessage(item, chatTypeHint);
    if (!message) return;
    result.push(message);
    if (isRecord(item) && Array.isArray(item.thread_replies)) {
      for (const reply of item.thread_replies) visit(reply);
    }
  };
  for (const item of list) visit(item);
  return result;
}

function chunk<T>(values: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size) as T[]);
  }
  return chunks;
}

export function createLarkClient(config: LarkClientConfig): LarkClient {
  const cliPath = (config.cliPath ?? "").trim() || "lark-cli";
  const profile = (config.profile ?? "").trim();
  const timeoutMs = config.timeoutMs ?? DEFAULT_LARK_TIMEOUT_MS;
  const runner = config.runner ?? createExecFileRunner();
  const reportApi = (
    method: ApiCallMethod,
    count = 1,
    quotaExceeded = false,
    succeeded = false,
  ) => {
    try {
      config.onApiCall?.({ method, count, quotaExceeded, succeeded });
    } catch {
      // metrics must never break API calls
    }
  };

  const profileArgs = (): string[] => {
    const args: string[] = [];
    if (profile) args.push("--profile", profile);
    return args;
  };

  const baseArgs = (): string[] => {
    const args = profileArgs();
    args.push("--as", "user");
    return args;
  };

  const botArgs = (): string[] => {
    const args = profileArgs();
    args.push("--as", "bot");
    return args;
  };

  const run = async (args: string[], metricMethod?: ApiCallMethod): Promise<unknown> => {
    try {
      const { stdout } = await runner(cliPath, args, { timeoutMs });
      const data = unwrapEnvelope(extractJson(stdout));
      if (metricMethod) reportApi(metricMethod, 1, false, true);
      return data;
    } catch (error) {
      if (metricMethod) reportApi(metricMethod, 1, isQuotaExceededError(error), false);
      throw error;
    }
  };

  const parseIdentity = (data: unknown): LarkIdentity => {
    const record = isRecord(data) ? data : {};
    const onBehalfOf = isRecord(record.onBehalfOf) ? record.onBehalfOf : {};
    return {
      profile: readString(record, "profile"),
      appId: readString(record, "appId"),
      brand: readString(record, "brand"),
      identity: readString(record, "identity"),
      tokenStatus: readString(record, "tokenStatus"),
      userName: readString(onBehalfOf, "userName", "name"),
      openId: readString(onBehalfOf, "openId", "open_id"),
      available: record.available === true,
      identitySource: readString(record, "identitySource"),
      defaultAs: readString(record, "defaultAs"),
      message: readString(record, "message"),
      hint: readString(record, "hint"),
      profileSource: readString(record, "profileSource"),
    };
  };

  const whoami = async (): Promise<LarkIdentity> => parseIdentity(await run([...baseArgs(), "whoami", "--json"]));

  const autoIdentity = async (): Promise<LarkIdentity> =>
    parseIdentity(await run([...profileArgs(), "whoami", "--json"]));

  const getChatInfo = async (chatId: string): Promise<LarkChatInfo> => {
    const id = chatId.trim();
    if (!id) throw new Error("getChatInfo needs chatId");
    const data = await run([...baseArgs(), "im", "chats", "get", "--chat-id", id, "--json"], "chatInfo");
    const record = isRecord(data) ? data : {};
    return {
      chatMode: readString(record, "chat_mode", "chatMode"),
      name: readString(record, "name", "chat_name"),
      groupMessageType: readString(record, "group_message_type", "groupMessageType"),
    };
  };

  let botChatListCache: { at: number; chats: Map<string, string> } | null = null;

  const parseBotChatList = (data: unknown): Map<string, string> => {
    const record = isRecord(data) ? data : {};
    const list = Array.isArray(record.chats)
      ? record.chats
      : Array.isArray(record.items)
        ? record.items
        : [];
    const chats = new Map<string, string>();
    for (const item of list) {
      if (!isRecord(item)) continue;
      const chatId = readString(item, "chat_id", "chatId");
      if (!chatId) continue;
      chats.set(chatId, readString(item, "name", "chat_name"));
    }
    return chats;
  };

  const checkBotInChat = async (
    chatId: string,
    options: { forceRefresh?: boolean } = {},
  ): Promise<BotChatCheckResult> => {
    const id = chatId.trim();
    if (!id) return { inChat: false, chatName: "", reason: "缺少群 chat_id" };
    const now = Date.now();
    if (
      !options.forceRefresh &&
      botChatListCache !== null &&
      now - botChatListCache.at < BOT_CHAT_LIST_TTL_MS
    ) {
      const name = botChatListCache.chats.get(id);
      return name !== undefined
        ? { inChat: true, chatName: name, reason: "" }
        : { inChat: false, chatName: "", reason: "机器人不在该群" };
    }
    try {
      const data = await run(
        [...botArgs(), "im", "+chat-list", "--page-all", "--json"],
        "botCheck",
      );
      const chats = parseBotChatList(data);
      botChatListCache = { at: now, chats };
      const name = chats.get(id);
      return name !== undefined
        ? { inChat: true, chatName: name, reason: "" }
        : { inChat: false, chatName: "", reason: "机器人不在该群" };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        inChat: false,
        chatName: "",
        reason: detail.slice(0, 300),
      };
    }
  };

  const getMessages = async (messageIds: readonly string[]): Promise<RawLarkMessage[]> => {
    const ids = messageIds.map((id) => id.trim()).filter(Boolean);
    if (ids.length === 0) return [];
    const messages: RawLarkMessage[] = [];
    for (const group of chunk(ids, 50)) {
      const data = await run(
        [
          ...baseArgs(),
          "im",
          "+messages-mget",
          "--message-ids",
          group.join(","),
          "--json",
        ],
        "mget",
      );
      const record = isRecord(data) ? data : {};
      const items = Array.isArray(data)
        ? data
        : Array.isArray(record.items)
          ? record.items
          : Array.isArray(record.messages)
            ? record.messages
            : [];
      messages.push(...normalizeMessages(items));
    }
    return messages;
  };

  const listChatMessages = async (input: ListChatMessagesInput): Promise<RawLarkMessage[]> => {
    const chatId = (input.chatId ?? "").trim();
    const userId = (input.userId ?? "").trim();
    if (!chatId && !userId) throw new Error("listChatMessages needs chatId or userId");
    const args = [...baseArgs(), "im", "+chat-messages-list"];
    if (chatId) args.push("--chat-id", chatId);
    else args.push("--user-id", userId);
    if (input.startTime) args.push("--start", formatLarkTime(input.startTime));
    if (input.endTime) args.push("--end", formatLarkTime(input.endTime));
    args.push("--order", input.order ?? "desc");
    args.push("--page-size", String(Math.min(Math.max(input.pageSize ?? 50, 1), 50)));
    args.push("--no-reactions", "--format", "json");

    const data = await run(args, "listChat");
    const record = isRecord(data) ? data : {};
    return normalizeMessages(record.messages);
  };

  const listThreadMessages = async (input: ListThreadMessagesInput): Promise<RawLarkMessage[]> => {
    const threadId = (input.threadId ?? "").trim();
    if (!threadId) throw new Error("listThreadMessages needs threadId");
    const chatId = (input.chatId ?? "").trim();
    const args = [...baseArgs(), "im", "+threads-messages-list", "--thread", threadId];
    args.push("--order", input.order ?? "desc");
    args.push("--page-size", String(Math.min(Math.max(input.pageSize ?? 50, 1), 50)));
    // Always skip reaction batch queries: otherwise a 50-message thread poll fires up to 3 extra API calls.
    args.push("--no-reactions", "--format", "json");

    const data = await run(args, "listThread");
    const record = isRecord(data) ? data : {};
    return normalizeMessages(record.messages).map((message) => ({
      ...message,
      threadId: message.threadId || threadId,
      chatId: message.chatId || chatId,
    }));
  };

  const searchMessageIds = async (input: SearchMessagesInput): Promise<string[]> => {
    const filter: Record<string, unknown> = {};
    const chatIds = (input.chatIds ?? []).map((id) => id.trim()).filter(Boolean);
    if (chatIds.length > 0) filter.chat_ids = chatIds;
    if (input.chatType) filter.chat_type = input.chatType;
    if (input.isAtMe) filter.is_at_me = true;
    if (input.excludeBotSender) filter.exclude_from_types = ["bot"];
    if (input.startTime || input.endTime) {
      const range: Record<string, string> = {};
      if (input.startTime) range.start_time = formatLarkTime(input.startTime);
      if (input.endTime) range.end_time = formatLarkTime(input.endTime);
      filter.time_range = range;
    }
    const pageSize = String(Math.min(Math.max(input.pageSize ?? 50, 1), 50));
    const body = { query: (input.query ?? "").trim(), filter };
    const args = [
      ...baseArgs(),
      "api",
      "POST",
      "/open-apis/im/v1/messages/search",
      "--params",
      JSON.stringify({ page_size: pageSize }),
      "--data",
      JSON.stringify(body),
    ];
    const data = await run(args, "search");
    const record = isRecord(data) ? data : {};
    const rawItems = Array.isArray(data)
      ? data
      : Array.isArray(record.items)
        ? record.items
        : Array.isArray(record.messages)
          ? record.messages
          : [];
    const ids: string[] = [];
    for (const entry of rawItems) {
      if (typeof entry === "string" && entry.trim()) {
        ids.push(entry.trim());
      } else if (isRecord(entry)) {
        const id = readString(entry, "message_id", "messageId", "id");
        if (id) ids.push(id);
      }
    }
    return [...new Set(ids)];
  };

  const searchMessages = async (input: SearchMessagesInput): Promise<RawLarkMessage[]> => {
    const args = [...baseArgs(), "im", "+messages-search"];
    const query = (input.query ?? "").trim();
    if (query) args.push("--query", query);
    const chatIds = (input.chatIds ?? []).map((id) => id.trim()).filter(Boolean);
    if (chatIds.length > 0) args.push("--chat-id", chatIds.join(","));
    if (input.chatType) args.push("--chat-type", input.chatType);
    if (input.isAtMe) args.push("--is-at-me");
    if (input.startTime) args.push("--start", formatLarkTime(input.startTime));
    if (input.endTime) args.push("--end", formatLarkTime(input.endTime));
    if (input.excludeBotSender) args.push("--exclude-sender-type", "bot");
    args.push("--page-size", String(Math.min(Math.max(input.pageSize ?? 50, 1), 50)));
    args.push("--no-reactions", "--format", "json");

    const data = await run(args, "search");
    const record = isRecord(data) ? data : {};
    return normalizeMessages(record.messages, input.chatType ?? "unknown");
  };

  const getMessagesReadStatus = async (messageIds: readonly string[]): Promise<Map<string, boolean> | null> => {
    const ids = messageIds.map((id) => id.trim()).filter(Boolean);
    if (ids.length === 0) return new Map();
    const statuses = new Map<string, boolean>();
    try {
      for (const group of chunk(ids, 50)) {
        const args = [
          ...baseArgs(),
          "im",
          "+messages-read-status",
          "--message-ids",
          group.join(","),
          "--json",
        ];
        const data = await run(args);
        const record = isRecord(data) ? data : {};
        const items = Array.isArray(record.items) ? record.items : [];
        for (const item of items) {
          if (!isRecord(item)) continue;
          const id = readString(item, "message_id", "messageId");
          if (id) statuses.set(id, item.is_read === true);
        }
      }
      return statuses;
    } catch {
      return null;
    }
  };

  return {
    whoami,
    autoIdentity,
    getChatInfo,
    checkBotInChat,
    getMessages,
    listChatMessages,
    listThreadMessages,
    searchMessages,
    searchMessageIds,
    getMessagesReadStatus,
  };
}
