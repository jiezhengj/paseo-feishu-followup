/** Result of saving the settings form, kept generic-free for the client bundle. */
export type SettingsSaveResult = Promise<boolean>;

/** Resolves to whether the action actually succeeded. */
export type ActionOutcome = Promise<boolean>;

/** Plain data the plugin persists. No dates as Date objects: everything is epoch milliseconds. */

export type ChatKind = "p2p" | "group" | "unknown";

export interface RawLarkMessage {
  messageId: string;
  chatId: string;
  chatType: ChatKind;
  chatName: string;
  senderId: string;
  senderName: string;
  senderType: string;
  isBot: boolean;
  content: string;
  msgType: string;
  createTime: string;
  threadId: string;
  deleted: boolean;
  appLink: string;
  /** Per-chat monotonic message sequence, used to order messages within the same minute. */
  position?: number;
  /**
   * Set by the inbox engine: `true` for a group message returned by an at-me
   * search, `false` for plain group traffic. Absent means "not classified yet".
   */
  mentionedMe?: boolean;
}

export type FollowupStatus = "active" | "timed_out" | "closed";

export interface FeishuFollowup {
  id: string;
  label: string;
  chatId: string;
  chatName: string;
  chatType: ChatKind;
  threadId: string;
  /** Message ids that existed when the follow-up was created. */
  baselineMessageIds: string[];
  /** Reply message ids already reported to the target agent. */
  seenMessageIds: string[];
  targetAgentId: string;
  targetWorkspaceId: string;
  targetSource: string;
  createdAt: number;
  updatedAt: number;
  lastReplyAt: number | null;
  replyCount: number;
  status: FollowupStatus;
  timeoutNotifiedAt: number | null;
  closedAt: number | null;
  /** True when the app bot is in this group and replies arrive via zero-quota bot events. */
  botBacked?: boolean;
}

export type InboxPriority = "high" | "medium" | "low";
export type InboxStatus = "new" | "done" | "ignored";

export interface InboxItem {
  messageId: string;
  chatId: string;
  chatType: ChatKind;
  chatName: string;
  threadId: string;
  senderId: string;
  senderName: string;
  content: string;
  /** Feishu display time, kept as text so it survives restarts unchanged. */
  createTime: string;
  /** When this plugin first saw the message. */
  seenAt: number;
  priority: InboxPriority;
  status: InboxStatus;
  isMention: boolean;
  appLink: string;
  /** Feishu message type (text, image, file, interactive, ...), absent on old stored items. */
  msgType?: string;
  /** Per-chat monotonic message sequence, absent on old stored items. */
  position?: number;
  dispatchedAt: number | null;
  dispatchedAgentId: string;
  triagedAt: number | null;
}

/** `spawn` means the binary could not be started; `auth` means it ran but is not signed in. */
export type ConnectionKind = "ok" | "auth" | "spawn" | "other";

export interface ConnectionState {
  status: "unknown" | "ready" | "error";
  /** Why the last check ended the way it did, so the UI can pick the right fix. */
  kind: ConnectionKind;
  message: string;
  /** Extra diagnostic lines shown under an abnormal connection state. */
  details: string[];
  userName: string;
  openId: string;
  profile: string;
  brand: string;
  checkedAt: number;
}

/** A conversation the user asked to keep out of the inbox for a while. */
export interface MutedChat {
  chatId: string;
  chatName: string;
  mutedAt: number;
  /** Epoch milliseconds, or null for a permanent mute. */
  expiresAt: number | null;
}

/** How a bound group session is allowed to answer. */
export type GroupReplyMode = "draft_only" | "agent_can_reply";

/** A long lived link between one Feishu group and one Paseo session. */
export interface GroupBinding {
  id: string;
  chatId: string;
  chatName: string;
  targetAgentId: string;
  enabled: boolean;
  /** Wake the bound session when someone mentions me in the group. */
  triggerOnMention: boolean;
  /** Also collect and wake for messages that do not mention me. */
  triggerOnAllMessages: boolean;
  replyMode: GroupReplyMode;
  createdAt: number;
  updatedAt: number;
  lastTriggeredAt: number | null;
  triggerCount: number;
}

export interface StoreMeta {
  myOpenId: string;
  myName: string;
  updatedAt: number;
}

/** Cached chat metadata so repeated messages in the same chat skip `chats/get`. */
export interface ChatCacheEntry {
  name: string;
  chatMode: string;
  groupMessageType: string;
  cachedAt: number;
  /** Cached result of `checkBotInChat`, avoiding repeated bot membership probes. */
  botInChat?: boolean;
  botCheckedAt?: number;
}

export type ApiCallSource = "inbox" | "followup" | "manual" | "other";

export type ApiCallMethod =
  | "search"
  | "mget"
  | "listChat"
  | "listThread"
  | "chatInfo"
  | "botCheck";

export interface ApiDailyTotal {
  date: string;
  total: number;
}

/** Local counter for quota-bearing Feishu OpenAPI calls made by this plugin. */
export interface ApiMetricsState {
  date: string;
  todayTotal: number;
  bySource: Record<ApiCallSource, number>;
  byMethod: Record<ApiCallMethod, number>;
  lastQuotaErrorAt: number | null;
  recentDays: ApiDailyTotal[];
}

export type BotEventStatus = "idle" | "connecting" | "ready" | "error";

export interface BotEventState {
  status: BotEventStatus;
  message: string;
  eventsReceived: number;
  lastEventAt: number | null;
}

export interface StoredState {
  version: 1;
  followups: FeishuFollowup[];
  inboxItems: InboxItem[];
  /** Global cap on message ids already reported, to avoid re-reporting after restarts. */
  seenMessageIds: string[];
  /** Epoch milliseconds of the last successful scan per scan key (followup, inbox). */
  cursors: Record<string, number>;
  /** Conversations excluded from the inbox until their mute expires. */
  mutedChats: MutedChat[];
  /** Groups with a long lived session binding. */
  groupBindings: GroupBinding[];
  /** Cached chat names / modes keyed by chat_id to avoid redundant chat lookups. */
  chatCache: Record<string, ChatCacheEntry>;
  /** Local API call counts for visibility and monthly quota estimation. */
  apiMetrics: ApiMetricsState;
  meta: StoreMeta;
}
