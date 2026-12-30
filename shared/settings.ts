import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Everything the plugin can be told to do lives here, so the settings screen and
 * the server side always agree on defaults and bounds.
 *
 * `larkProfile` is empty by default: an empty profile means the lark-cli call is
 * made without `--profile`, which uses whatever default profile the machine has.
 */
export const feishuSettingsSchema = z.object({
  // 飞书连接
  larkCliPath: z.string().default("lark-cli"),
  larkProfile: z.string().default(""),

  // 定向跟进
  followupEnabled: z.boolean().default(true),
  // Agent 用 lark-cli 发出消息后，自动为发起会话建立跟进
  autoFollowAfterSend: z.boolean().default(true),
  // 普通群内发消息时是否跟进整个群；话题群始终只跟进对应话题
  autoFollowGroupChat: z.boolean().default(true),
  // 跟进回复是否忽略机器人/应用账号发出的消息（默认放行）
  followupFilterBots: z.boolean().default(false),
  followupPollIntervalSeconds: z.number().int().min(15).max(3600).default(60),
  followupTimeoutEnabled: z.boolean().default(true),
  followupTimeoutHours: z.number().int().min(1).max(720).default(72),
  // 收到回复后长时间静默，或累计唤醒次数达到上限时自动收尾
  followupIdleCloseEnabled: z.boolean().default(false),
  followupIdleCloseHours: z.number().int().min(1).max(720).default(24),
  followupMaxRepliesEnabled: z.boolean().default(true),
  followupMaxReplies: z.number().int().min(1).max(200).default(10),

  // 被动收件箱
  inboxEnabled: z.boolean().default(true),
  inboxPollIntervalSeconds: z.number().int().min(30).max(3600).default(180),
  inboxIncludeP2p: z.boolean().default(true),
  inboxIncludeMentions: z.boolean().default(true),
  inboxIncludeGroupMessages: z.boolean().default(false),
  inboxGroupAllowlist: z.string().default(""),
  inboxFilterBots: z.boolean().default(false),
  // 额外忽略的发送者 open_id 列表（逗号/分号/换行/空白分隔）
  ignoredSenderIds: z.string().default(""),
  inboxRetentionDays: z.number().int().min(1).max(90).default(7),
  inboxAutoTriageEnabled: z.boolean().default(false),
  inboxAutoTriageTargetAgentId: z.string().default(""),
  inboxAutoTriageWorkspaceId: z.string().default(""),
  // 仅影响待办梳理本身，与派发消息的会话无关
  triageProfileId: z.string().default(""),
  triageProvider: z.string().default(""),
  triageModel: z.string().default(""),

  // 启动时的离线回捞
  catchupOnStartupEnabled: z.boolean().default(true),
  catchupMaxHours: z.number().int().min(1).max(168).default(24),
  catchupIncludeP2p: z.boolean().default(true),
  catchupIncludeMentions: z.boolean().default(true),
  catchupIncludeGroupMessages: z.boolean().default(false),

  // 免打扰
  quietHoursEnabled: z.boolean().default(false),
  quietHoursStart: z.string().default("22:00"),
  quietHoursEnd: z.string().default("09:00"),
  quietHoursPauseFollowup: z.boolean().default(false),
});

export type FeishuSettingsValues = z.infer<typeof feishuSettingsSchema>;

export const feishuSettings = defineSettings({
  id: "feishu-followup",
  scope: "host",
  version: 1,
  schema: feishuSettingsSchema,
});

export const DEFAULT_SETTINGS: FeishuSettingsValues = feishuSettingsSchema.parse({});

export const LIMITS = {
  followupPollIntervalSeconds: { min: 15, max: 3600 },
  followupTimeoutHours: { min: 1, max: 720 },
  followupIdleCloseHours: { min: 1, max: 720 },
  followupMaxReplies: { min: 1, max: 200 },
  inboxPollIntervalSeconds: { min: 30, max: 3600 },
  inboxRetentionDays: { min: 1, max: 90 },
  catchupMaxHours: { min: 1, max: 168 },
} as const;

export function clampInteger(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}
