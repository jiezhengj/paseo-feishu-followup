import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { parseBotMessageEvent } from "../server/bot-event-engine.ts";
import { buildReplyWakeText, sortMessagesChronologically } from "../server/followup-engine.ts";
import { buildBindingBatchWakePrompt, toInboxItem } from "../server/inbox-engine.ts";
import { normalizeMessage, parseMessagePosition } from "../server/lark-client.ts";
import { buildDispatchPrompt } from "../server/service.ts";
import { FeishuStore } from "../server/store.ts";
import type { GroupBinding, InboxItem } from "../shared/types.ts";
import { followup, message, tempDir } from "./helpers.ts";

function inboxItem(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    messageId: "om_default",
    chatId: "oc_chat",
    chatType: "group",
    chatName: "项目群",
    threadId: "",
    senderId: "ou_sender",
    senderName: "同事",
    content: "收到",
    createTime: "2026-12-29 21:56",
    seenAt: 1_000,
    priority: "medium",
    status: "new",
    isMention: false,
    appLink: "",
    dispatchedAt: null,
    dispatchedAgentId: "",
    triagedAt: null,
    ...overrides,
  };
}

function binding(overrides: Partial<GroupBinding> = {}): GroupBinding {
  return {
    id: "binding_1",
    chatId: "oc_chat",
    chatName: "项目群",
    targetAgentId: "agent_target",
    enabled: true,
    triggerOnMention: true,
    triggerOnAllMessages: true,
    replyMode: "agent_can_reply",
    createdAt: 1,
    updatedAt: 1,
    lastTriggeredAt: null,
    triggerCount: 0,
    ...overrides,
  };
}

test("buildReplyWakeText orders same-minute messages by position ascending", () => {
  const replies = [
    message({ messageId: "om_479", position: 479, content: "内容-479" }),
    message({ messageId: "om_478", position: 478, content: "内容-478" }),
    message({ messageId: "om_477", position: 477, content: "内容-477" }),
  ].map((item) => ({ ...item, createTime: "2026-12-29 21:56" }));
  const wake = buildReplyWakeText(followup({ label: "跟进" }), replies, 1_000_000);
  assert.ok(wake.indexOf("om_477") < wake.indexOf("om_478"));
  assert.ok(wake.indexOf("om_478") < wake.indexOf("om_479"));
  assert.ok(wake.indexOf("内容-477") < wake.indexOf("内容-478"));
  assert.ok(wake.indexOf("内容-478") < wake.indexOf("内容-479"));
});

test("sortMessagesChronologically prefers position within one chat and time across chats", () => {
  const ordered = sortMessagesChronologically([
    message({ messageId: "om_b", chatId: "oc_1", position: 20, createTime: "2026-12-29 21:56" }),
    message({ messageId: "om_a", chatId: "oc_1", position: 10, createTime: "2026-12-29 21:56" }),
    message({ messageId: "om_c", chatId: "oc_2", position: 5, createTime: "2026-12-29 21:55" }),
  ]);
  assert.deepEqual(
    ordered.map((item) => item.messageId),
    ["om_c", "om_a", "om_b"],
  );
  const sameTimeAcrossChats = sortMessagesChronologically([
    message({ messageId: "om_late", chatId: "oc_1", position: 9, createTime: "2026-12-29 21:56" }),
    message({ messageId: "om_early", chatId: "oc_2", position: 2, createTime: "2026-12-29 21:56" }),
  ]);
  assert.deepEqual(
    sameTimeAcrossChats.map((item) => item.messageId),
    ["om_early", "om_late"],
  );
});

test("sortMessagesChronologically keeps time and input order when position is absent", () => {
  const noPosition = sortMessagesChronologically([
    message({ messageId: "om_b", createTime: "2026-12-29 21:56" }),
    message({ messageId: "om_a", createTime: "2026-12-29 21:55" }),
    message({ messageId: "om_c", createTime: "2026-12-29 21:56" }),
  ]);
  assert.deepEqual(
    noPosition.map((item) => item.messageId),
    ["om_a", "om_b", "om_c"],
  );
});

test("parseMessagePosition reads raw fields first and falls back to app link", () => {
  assert.equal(
    parseMessagePosition(
      { message_position: "479", position: 12, message_app_link: "https://example.com/m?position=99" },
      "https://example.com/m?position=99",
    ),
    479,
  );
  assert.equal(
    parseMessagePosition(
      { messagePosition: 478, message_app_link: "https://example.com/m?position=99" },
      "https://example.com/m?position=99",
    ),
    478,
  );
  assert.equal(parseMessagePosition({}, "https://example.com/m?foo=1&position=477"), 477);
  assert.equal(parseMessagePosition({ position: "abc" }, "https://example.com/m?position=477"), 477);
  assert.equal(parseMessagePosition({ position: -1 }, "https://example.com/m?foo=1"), undefined);
  assert.equal(parseMessagePosition({ position: 1.5 }, "https://example.com/m?foo=1"), undefined);
});

test("normalizeMessage prefers message_position and falls back to message_app_link", () => {
  const preferred = normalizeMessage({
    message_id: "om_1",
    chat_id: "oc_1",
    chat_type: "group",
    msg_type: "text",
    create_time: "2026-12-29 21:56",
    content: "hello",
    sender: { id: "ou_sender", name: "同事", sender_type: "user" },
    message_position: "479",
    message_app_link: "https://example.com/m?position=477",
  });
  assert.equal(preferred?.position, 479);
  const fallback = normalizeMessage({
    message_id: "om_2",
    chat_id: "oc_1",
    chat_type: "group",
    msg_type: "text",
    create_time: "2026-12-29 21:56",
    content: "hello",
    sender: { id: "ou_sender", name: "同事", sender_type: "user" },
    message_app_link: "https://example.com/m?foo=1&position=477",
  });
  assert.equal(fallback?.position, 477);
});

test("parseBotMessageEvent carries parsed position", () => {
  const parsed = parseBotMessageEvent(
    JSON.stringify({
      message_id: "om_9",
      chat_id: "oc_g",
      chat_type: "group",
      sender_id: "ou_u",
      sender_type: "user",
      content: "hello",
      message_type: "text",
      create_time: "2026-12-29 21:56",
      message_position: 478,
      message_app_link: "https://example.com/m?position=477",
    }),
    "ou_me",
  );
  assert.equal(parsed?.position, 478);
});

test("binding batch prompt and dispatch prompt order same-minute messages by position", () => {
  const batch = buildBindingBatchWakePrompt(
    [
      inboxItem({ messageId: "om_479", content: "内容-479", position: 479 }),
      inboxItem({ messageId: "om_478", content: "内容-478", position: 478 }),
      inboxItem({ messageId: "om_477", content: "内容-477", position: 477 }),
    ],
    binding(),
  );
  assert.ok(batch.indexOf("om_477") < batch.indexOf("om_478"));
  assert.ok(batch.indexOf("om_478") < batch.indexOf("om_479"));

  const dispatch = buildDispatchPrompt(
    [
      inboxItem({ messageId: "om_479", content: "内容-479", position: 479 }),
      inboxItem({ messageId: "om_478", content: "内容-478", position: 478 }),
      inboxItem({ messageId: "om_477", content: "内容-477", position: 477 }),
    ],
    "郑杰",
  );
  assert.ok(dispatch.indexOf("om_477") < dispatch.indexOf("om_478"));
  assert.ok(dispatch.indexOf("om_478") < dispatch.indexOf("om_479"));
});

test("toInboxItem preserves valid position", () => {
  const item = toInboxItem(message({ position: 477 }), 1_000);
  assert.equal(item.position, 477);
});

test("store tolerates old inbox items without position and keeps a valid position", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const file = join(dir, "state.json");
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        inboxItems: [
          inboxItem({ messageId: "om_old" }),
          inboxItem({ messageId: "om_pos", position: 477 }),
        ],
      }),
      "utf8",
    );
    const store = new FeishuStore(file, () => 1_000);
    await store.load();
    const items = store.snapshot().inboxItems;
    assert.equal(items.length, 2);
    assert.equal("position" in (items[0] ?? {}), false);
    assert.equal(items[1]?.position, 477);
  } finally {
    await cleanup();
  }
});
