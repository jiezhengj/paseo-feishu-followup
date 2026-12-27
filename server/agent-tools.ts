import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { FeishuFollowup, InboxStatus } from "../shared/types.ts";
import type { FeishuFollowupService } from "./service.ts";
import { resolveTargetAgent } from "./target-routing.ts";
import type { TargetResolution } from "./target-routing.ts";

export interface ToolBinding {
  service: FeishuFollowupService;
  /** The agent whose session opened and received these tools. */
  callerAgentId: string;
  /** Session labels captured when that agent opened. */
  labels: Readonly<Record<string, string>> | null;
  parentAgentId: string | null;
}

const SOURCE_LABEL: Record<TargetResolution["source"], string> = {
  explicit: "显式指定",
  "parent-label": "父级会话",
  "parent-context": "父级会话",
  caller: "当前会话",
};

export const FEISHU_SYSTEM_PROMPT = [
  "如果用户要你留意某个飞书群或私聊里的回复，用 watch_feishu_followup 建立跟进，而不是反复手动查询。",
  "默认挂监听，拿不准就挂：通过 lark-cli 对外发出飞书消息后，默认调用 watch_feishu_followup 建立跟进（chatId 用消息落地的会话，threadId 用话题句柄，话题群取所发消息的 message_id）；它是幂等的，已有活跃跟进时不会重复创建。只有当你明确把握这条消息纯粹是单向输出、确实不需要对方任何后续回复，或用户明确交代不用跟进时，才可不挂（纯单向群推送优先走自定义机器人 Webhook）；拿不准时一律先挂上。后续若对话收尾或偏离目标，可再语义判断调用 close_feishu_followup 关闭。不要以群人数多、怕打扰或历史上曾关闭过该会话跟进为由自行跳过，也不要在委派给子会话的指令中禁止挂监听。",
  "消息发出后立刻生效且对话可见，长任务轮次里也能当场被对方回复唤醒。",
  "插件在本轮结束后的自动跟进（默认覆盖私聊、话题群与普通群，除非用户在设置页关闭「普通群外发后也自动跟进」）作为防漏兜底：它可能在你发出消息几分钟之后才补建，因此本轮中途用 list_feishu_followups 查不到属于正常，不要因此断定插件坏了。",
  "自动跟进只在本轮结束时补建；同一会话若已有别的会话的活跃跟进，会转给最新发消息的会话，所以不必自己抢。子 Agent 代发消息时自动跟进自动归属父级主控会话，与 watch_feishu_followup 默认 wakeParent 行为一致。",
  "专职监听子 Agent 可传 wakeParent: false，或在创建时设置 labels: { \"feishu.watch-owner\": \"self\" }，监听权会锁定在子 Agent 自己身上，不会在回复后被自动跟进抢回主控；如需主控收回，显式调用 watch_feishu_followup 即可。",
  "跟进只通过官方 lark-cli 的只读命令监听消息；当用户把飞书消息派发给你接管或授权回复时，可直接通过 lark-cli 回复对方，但务必在回复开头注明 AI 分身身份（如「我是某某的 AI 分身」），并在本会话汇报已发内容。",
  "用户问起飞书跟进或收件箱时，用 list_feishu_followups 和 list_feishu_inbox 读取，不要猜测内容。",
  "飞书 API 额度纪律：调用 lark-cli 读取消息（+chat-messages-list / +threads-messages-list / +messages-search）时务必带上 --no-reactions 并合理限制 --page-size（如 10～20），禁止在对话内循环轮询飞书；纯单向通知向群推送时，优先使用群自定义机器人 Webhook（不计入企业月度 API 额度）。",
].join("\n");

/**
 * Identifies any historical or current copy of this plugin's Feishu prompt.
 * Every revision has always mentioned both the follow-up tool and lark-cli.
 */
function isFeishuSystemPromptEntry(entry: string): boolean {
  return entry.includes("watch_feishu_followup") && entry.includes("lark-cli");
}

/**
 * Keeps exactly one copy of the latest Feishu system prompt: stale revisions and
 * duplicates are folded into a single entry at the first historical position,
 * or appended at the end when no earlier copy exists.
 */
export function upsertFeishuSystemPrompt(
  prompts: readonly string[],
  latest: string = FEISHU_SYSTEM_PROMPT,
): string[] {
  const result: string[] = [];
  let inserted = false;
  for (const prompt of prompts) {
    if (prompt === latest || isFeishuSystemPromptEntry(prompt)) {
      if (!inserted) {
        result.push(latest);
        inserted = true;
      }
      continue;
    }
    result.push(prompt);
  }
  if (!inserted) result.push(latest);
  return result;
}

function followupLine(followup: FeishuFollowup): string {
  const where = followup.chatName || followup.chatId;
  const thread = followup.threadId ? `（话题 ${followup.threadId}）` : "";
  const replies = followup.replyCount > 0 ? `，已收到 ${followup.replyCount} 条回复` : "";
  const auto = followup.targetSource === "auto-send" ? " · 自动跟进" : "";
  const source = followup.targetSource.trim();
  const owner = followup.targetAgentId.trim() || "(空)";
  const sourceLabel = source !== "" ? `（${source}）` : "";
  return `${followup.label} · ${where}${thread} · ${followup.status}${auto}${replies} · 归属 ${owner}${sourceLabel} · id ${followup.id}`;
}

export function buildFollowupTools(binding: ToolBinding) {
  const { service, callerAgentId, labels, parentAgentId } = binding;

  const watch = defineAgentTool({
    name: "watch_feishu_followup",
    title: "建立飞书跟进",
    description:
      "在后台静默跟踪一个飞书/Lark 会话（群聊、私聊或某个话题）里的新回复。只有出现对方的新消息时才向目标 Paseo 会话发送一条唤醒，自己发的消息和已经看到的消息不会重复提醒。默认把唤醒发给父级主控会话。",
    input: z.object({
      chatId: z.string().min(1).describe("飞书会话 id，形如 oc_xxx；也可以用搜索结果里的 chat_id"),
      label: z.string().optional().describe("给人看的跟进名称，例如「客户报价确认」"),
      threadId: z
        .string()
        .optional()
        .describe("只跟踪某个话题时传入话题 id（omt_xxx）；不传则跟踪整个会话"),
      targetAgentId: z.string().optional().describe("显式指定接收唤醒的 Paseo agent id"),
      wakeParent: z
        .boolean()
        .optional()
        .describe("默认 true：当前是子会话时唤醒父级主控；false 则唤醒当前会话"),
    }),
    async execute(input, ctx) {
      const target = resolveTargetAgent({
        targetAgentId: input.targetAgentId,
        wakeParent: input.wakeParent,
        callerAgentId,
        parentAgentId: ctx.agent.parentAgentId ?? parentAgentId,
        labels,
      });
      try {
        const { followup } = await service.watch({
          chatId: input.chatId,
          label: input.label,
          threadId: input.threadId,
          targetAgentId: target.targetAgentId,
          targetSource: target.source,
        });
        const lines = [
          "已建立飞书跟进",
          `跟进名称：${followup.label}`,
          `会话：${followup.chatName || followup.chatId}`,
          `目标唤醒会话：${target.targetAgentId}（${SOURCE_LABEL[target.source]}）`,
          `基线消息数：${followup.baselineMessageIds.length}，从现在起的新回复才会提醒`,
        ];
        if (target.note) lines.push(`提示：${target.note}`);
        return {
          text: lines.join("\n"),
          structuredContent: {
            created: true,
            followup: {
              id: followup.id,
              label: followup.label,
              chatId: followup.chatId,
              threadId: followup.threadId,
              targetAgentId: followup.targetAgentId,
              targetSource: followup.targetSource,
              baselineCount: followup.baselineMessageIds.length,
            },
          },
        };
      } catch (error) {
        return {
          isError: true,
          text: `建立跟进失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  });

  const close = defineAgentTool({
    name: "close_feishu_followup",
    title: "结束飞书跟进",
    description: "结束一条正在进行的飞书跟进，之后不再检查该会话的新回复。",
    input: z.object({
      id: z.string().optional().describe("跟进 id；与 chatId 二选一"),
      chatId: z.string().optional().describe("按会话 id 找到进行中的跟进"),
    }),
    async execute(input) {
      const list = await service.listFollowups(false);
      const match = input.id
        ? list.find((item) => item.id === input.id)
        : input.chatId
          ? list.find((item) => item.chatId === input.chatId)
          : undefined;
      if (!match) {
        return { isError: true, text: "没有找到匹配的进行中跟进" };
      }
      const result = await service.closeFollowup(match.id);
      return {
        text: result.message,
        structuredContent: { ok: result.ok, id: match.id },
      };
    },
  });

  const listFollowups = defineAgentTool({
    name: "list_feishu_followups",
    title: "查看飞书跟进",
    description: "列出当前的飞书跟进及其状态、回复数量和目标会话。",
    input: z.object({
      includeClosed: z.boolean().optional().describe("默认 true：包含已结束和已超时的跟进"),
      targetAgentId: z.string().optional().describe("只看发给某个 Paseo 会话的跟进"),
    }),
    async execute(input) {
      const items = await service.listFollowups(input.includeClosed ?? true, input.targetAgentId);
      if (items.length === 0) {
        return { text: "当前没有飞书跟进。", structuredContent: { followups: [] } };
      }
      return {
        text: items.map(followupLine).join("\n"),
        structuredContent: {
          followups: items.map((item) => ({
            id: item.id,
            label: item.label,
            chatId: item.chatId,
            chatName: item.chatName,
            threadId: item.threadId,
            status: item.status,
            replyCount: item.replyCount,
            targetAgentId: item.targetAgentId,
            targetSource: item.targetSource,
            createdAt: item.createdAt,
            lastReplyAt: item.lastReplyAt,
          })),
        },
      };
    },
  });

  const listInbox = defineAgentTool({
    name: "list_feishu_inbox",
    title: "查看飞书收件箱",
    description: "读取插件收件箱里被动收集的飞书私聊消息和群聊 @我 消息。",
    input: z.object({
      status: z.enum(["new", "done", "ignored", "all"]).optional().describe("默认 new"),
      limit: z.number().int().min(1).max(50).optional().describe("默认 20 条"),
    }),
    async execute(input) {
      const status = (input.status ?? "new") as InboxStatus | "all";
      const limit = input.limit ?? 20;
      const items = (await service.inboxItems(status)).slice(0, limit);
      if (items.length === 0) {
        return { text: "收件箱里没有符合条件的消息。", structuredContent: { items: [] } };
      }
      const text = items
        .map((item, index) => {
          const where = item.chatName || (item.chatType === "p2p" ? "私聊" : "群聊");
          const sender = item.senderName || item.senderId || "未知成员";
          const body = item.content.replace(/\s+/g, " ").slice(0, 600);
          return `${index + 1}. [${where}] ${sender}：${body}（${item.status}）`;
        })
        .join("\n");
      return {
        text,
        structuredContent: {
          items: items.map((item) => ({
            messageId: item.messageId,
            chatId: item.chatId,
            chatName: item.chatName,
            chatType: item.chatType,
            senderName: item.senderName,
            content: item.content.slice(0, 6000),
            priority: item.priority,
            status: item.status,
            seenAt: item.seenAt,
            appLink: item.appLink,
          })),
        },
      };
    },
  });

  return [watch, close, listFollowups, listInbox];
}
