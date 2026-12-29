import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const chatKindSchema = z.enum(["p2p", "group", "unknown"]);
export const followupStatusSchema = z.enum(["active", "timed_out", "closed"]);
export const inboxPrioritySchema = z.enum(["high", "medium", "low"]);
export const inboxStatusSchema = z.enum(["new", "done", "ignored"]);

export const followupSchema = z.object({
  id: z.string(),
  label: z.string(),
  chatId: z.string(),
  chatName: z.string(),
  chatType: chatKindSchema,
  threadId: z.string(),
  targetAgentId: z.string(),
  targetWorkspaceId: z.string(),
  targetSource: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastReplyAt: z.number().nullable(),
  replyCount: z.number(),
  status: followupStatusSchema,
  timeoutNotifiedAt: z.number().nullable(),
  closedAt: z.number().nullable(),
  botBacked: z.boolean().default(false),
});

export const inboxItemSchema = z.object({
  messageId: z.string(),
  chatId: z.string(),
  chatType: chatKindSchema,
  chatName: z.string(),
  senderId: z.string(),
  senderName: z.string(),
  content: z.string(),
  seenAt: z.number(),
  priority: inboxPrioritySchema,
  status: inboxStatusSchema,
  isMention: z.boolean(),
  appLink: z.string(),
  msgType: z.string().optional(),
  position: z.number().int().nonnegative().optional(),
  dispatchedAt: z.number().nullable(),
  dispatchedAgentId: z.string(),
  triagedAt: z.number().nullable(),
});

export const mutedChatSchema = z.object({
  chatId: z.string(),
  chatName: z.string(),
  mutedAt: z.number(),
  expiresAt: z.number().nullable(),
});

export const groupReplyModeSchema = z.enum(["draft_only", "agent_can_reply"]);

export const groupBindingSchema = z.object({
  id: z.string(),
  chatId: z.string(),
  chatName: z.string(),
  targetAgentId: z.string(),
  enabled: z.boolean(),
  triggerOnMention: z.boolean(),
  triggerOnAllMessages: z.boolean(),
  replyMode: groupReplyModeSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  lastTriggeredAt: z.number().nullable(),
  triggerCount: z.number(),
});

export const connectionKindSchema = z.enum(["ok", "auth", "spawn", "other"]);

export const connectionSchema = z.object({
  status: z.enum(["unknown", "ready", "error"]),
  kind: connectionKindSchema,
  message: z.string(),
  details: z.array(z.string()),
  userName: z.string(),
  openId: z.string(),
  profile: z.string(),
  brand: z.string(),
  checkedAt: z.number(),
});

export const apiMetricsSchema = z.object({
  date: z.string(),
  todayTotal: z.number().int().nonnegative(),
  bySource: z.object({
    inbox: z.number().int().nonnegative(),
    followup: z.number().int().nonnegative(),
    manual: z.number().int().nonnegative(),
    other: z.number().int().nonnegative(),
  }),
  byMethod: z.object({
    search: z.number().int().nonnegative(),
    mget: z.number().int().nonnegative(),
    listChat: z.number().int().nonnegative(),
    listThread: z.number().int().nonnegative(),
    chatInfo: z.number().int().nonnegative(),
    botCheck: z.number().int().nonnegative(),
  }),
  lastQuotaErrorAt: z.number().nullable(),
  recentDays: z.array(
    z.object({
      date: z.string(),
      total: z.number().int().nonnegative(),
    }),
  ),
});

export const botEventStatusSchema = z.enum(["idle", "connecting", "ready", "error"]);

export const botEventsSchema = z.object({
  status: botEventStatusSchema,
  message: z.string(),
  eventsReceived: z.number().int().nonnegative(),
  lastEventAt: z.number().nullable(),
});

export const publicStateSchema = z.object({
  followups: z.array(followupSchema),
  inboxItems: z.array(inboxItemSchema),
  connection: connectionSchema,
  counts: z.object({
    activeFollowups: z.number(),
    newInbox: z.number(),
    newBadgeInbox: z.number(),
    totalInbox: z.number(),
  }),
  followupScanAt: z.number(),
  inboxScanAt: z.number(),
  followupEnabled: z.boolean(),
  inboxEnabled: z.boolean(),
  mutedChats: z.array(mutedChatSchema),
  groupBindings: z.array(groupBindingSchema),
  quietHours: z.object({
    enabled: z.boolean(),
    active: z.boolean(),
    start: z.string(),
    end: z.string(),
  }),
  apiMetrics: apiMetricsSchema,
  botEvents: botEventsSchema,
});

export type PublicFollowup = z.infer<typeof followupSchema>;
export type PublicInboxItem = z.infer<typeof inboxItemSchema>;
export type PublicMutedChat = z.infer<typeof mutedChatSchema>;
export type PublicGroupBinding = z.infer<typeof groupBindingSchema>;
export type PublicApiMetrics = z.infer<typeof apiMetricsSchema>;
export type PublicBotEvents = z.infer<typeof botEventsSchema>;
export type PublicState = z.infer<typeof publicStateSchema>;

export const triageProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  model: z.string(),
  modeId: z.string(),
  thinkingOptionId: z.string(),
  systemPrompt: z.string(),
  notes: z.string(),
});

export const triageModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
});

export const triageProviderSchema = z.object({
  provider: z.string(),
  label: z.string(),
  models: z.array(triageModelSchema),
});

export const triageOptionsSchema = z.object({
  profiles: z.array(triageProfileSchema),
  providers: z.array(triageProviderSchema),
  warnings: z.array(z.string()),
});

export type PublicTriageProfile = z.infer<typeof triageProfileSchema>;
export type PublicTriageProvider = z.infer<typeof triageProviderSchema>;
export type TriageOptions = z.infer<typeof triageOptionsSchema>;

export const agentTargetSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  provider: z.string(),
  projectName: z.string(),
  workspaceName: z.string(),
  cwd: z.string(),
  updatedAt: z.string(),
  /** Set when this session was opened by another session instead of by the user. */
  parentAgentId: z.string(),
});

export const agentTargetsSchema = z.object({
  targets: z.array(agentTargetSchema),
  warnings: z.array(z.string()),
  /** How many sessions match the filter, before the page slice. */
  total: z.number().int().nonnegative(),
  /** Sub-agent sessions left out of `targets` because the caller did not ask for them. */
  hiddenSubagents: z.number().int().nonnegative(),
});

export type PublicAgentTarget = z.infer<typeof agentTargetSchema>;
export type AgentTargets = z.infer<typeof agentTargetsSchema>;

export const testConnectionResultSchema = z.object({
  ok: z.boolean(),
  kind: connectionKindSchema,
  message: z.string(),
  details: z.array(z.string()),
  userName: z.string(),
  openId: z.string(),
  profile: z.string(),
  brand: z.string(),
  tokenStatus: z.string(),
});

export const actionResultSchema = z.object({
  ok: z.boolean(),
  message: z.string(),
  state: publicStateSchema,
});

export const getState = defineRpc({
  name: "feishu-followup.get-state",
  input: z.object({}),
  output: publicStateSchema,
});

export const testConnection = defineRpc({
  name: "feishu-followup.test-connection",
  input: z.object({
    larkCliPath: z.string().optional(),
    larkProfile: z.string().optional(),
  }),
  output: testConnectionResultSchema,
});

export const refreshNow = defineRpc({
  name: "feishu-followup.refresh-now",
  input: z.object({ scope: z.enum(["all", "followup", "inbox"]).default("all") }),
  output: actionResultSchema,
});

export const closeFollowup = defineRpc({
  name: "feishu-followup.close-followup",
  input: z.object({ id: z.string().min(1) }),
  output: actionResultSchema,
});

export const deleteFollowup = defineRpc({
  name: "feishu-followup.delete-followup",
  input: z.object({ id: z.string().min(1) }),
  output: actionResultSchema,
});

export const reopenFollowup = defineRpc({
  name: "feishu-followup.reopen-followup",
  input: z.object({ id: z.string().min(1) }),
  output: actionResultSchema,
});

export const muteChat = defineRpc({
  name: "feishu-followup.mute-chat",
  input: z.object({
    chatId: z.string().min(1),
    chatName: z.string().default(""),
    /** Hours to stay quiet, or null for a permanent mute. */
    durationHours: z.number().int().min(1).max(720).nullable().default(24),
  }),
  output: actionResultSchema,
});

export const unmuteChat = defineRpc({
  name: "feishu-followup.unmute-chat",
  input: z.object({ chatId: z.string().min(1) }),
  output: actionResultSchema,
});

export const upsertGroupBinding = defineRpc({
  name: "feishu-followup.upsert-group-binding",
  input: z.object({
    chatId: z.string().min(1),
    chatName: z.string().default(""),
    targetAgentId: z.string().min(1),
    enabled: z.boolean().optional(),
    triggerOnMention: z.boolean().optional(),
    triggerOnAllMessages: z.boolean().optional(),
    replyMode: groupReplyModeSchema.optional(),
  }),
  output: actionResultSchema,
});

export const removeGroupBinding = defineRpc({
  name: "feishu-followup.remove-group-binding",
  input: z.object({
    chatId: z.string().optional(),
    id: z.string().optional(),
  }),
  output: actionResultSchema,
});

export const markInboxItem = defineRpc({
  name: "feishu-followup.mark-inbox-item",
  input: z.object({ messageId: z.string().min(1), status: z.enum(["new", "done", "ignored"]) }),
  output: actionResultSchema,
});

export const dispatchInboxToAgent = defineRpc({
  name: "feishu-followup.dispatch-inbox-to-agent",
  input: z.object({
    messageIds: z.array(z.string().min(1)).min(1).max(50),
    agentId: z.string().min(1),
    alsoFollowup: z.boolean().default(false),
  }),
  output: actionResultSchema,
});

export const dispatchInboxToNewAgent = defineRpc({
  name: "feishu-followup.dispatch-inbox-to-new-agent",
  input: z.object({
    messageIds: z.array(z.string().min(1)).min(1).max(50),
    workspaceId: z.string().min(1),
    provider: z.string().default(""),
    alsoFollowup: z.boolean().default(false),
  }),
  output: actionResultSchema,
});

export const listTriageOptions = defineRpc({
  name: "feishu-followup.list-triage-options",
  input: z.object({}),
  output: triageOptionsSchema,
});

export const listAgentTargets = defineRpc({
  name: "feishu-followup.list-agent-targets",
  input: z.object({
    // Sessions opened by another session are noise unless explicitly asked for.
    includeSubagents: z.boolean().default(false),
    limit: z.number().int().min(1).max(500).default(200),
  }),
  output: agentTargetsSchema,
});

export const runAiTriage = defineRpc({
  name: "feishu-followup.run-ai-triage",
  input: z.object({
    agentId: z.string().optional(),
    workspaceId: z.string().optional(),
    profileId: z.string().optional(),
    provider: z.string().optional(),
    model: z.string().optional(),
  }),
  output: actionResultSchema,
});

export const stateStream = defineSubscription({
  name: "feishu-followup.state-stream",
  input: z.object({}),
  event: publicStateSchema,
});
