import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { BotEventEngine, parseBotMessageEvent } from "../server/bot-event-engine.ts";
import { FollowupEngine, selectNewReplies } from "../server/followup-engine.ts";
import {
  InboxEngine,
  selectInboxCandidates,
  toInboxItem,
} from "../server/inbox-engine.ts";
import type { LarkClient } from "../server/lark-client.ts";
import {
  isConversationalMessage,
  isIgnoredSender,
  parseIgnoredSenderIds,
} from "../server/message-filter.ts";
import { FeishuStore } from "../server/store.ts";
import type { InboxItem } from "../shared/types.ts";
import {
  followup,
  larkIdentity,
  message,
  settings,
  tempDir,
} from "./helpers.ts";

const NOW = 20_000_000_000;

function systemMessage(overrides: Parameters<typeof message>[0] = {}) {
  return message({
    msgType: "system",
    senderId: "",
    senderName: "",
    senderType: "",
    isBot: false,
    content: "",
    ...overrides,
  });
}

function larkClient(messages: Parameters<typeof selectNewReplies>[0]): LarkClient {
  return {
    whoami: async () => larkIdentity({ userName: "我", openId: "ou_me" }),
    autoIdentity: async () => larkIdentity({ identity: "bot" }),
    getChatInfo: async () => ({ chatMode: "", name: "", groupMessageType: "" }),
    getMessages: async () => [],
    listChatMessages: async () => [...messages],
    listThreadMessages: async () => [...messages],
    searchMessages: async () => [...messages],
    getMessagesReadStatus: async () => null,
  };
}

test("isConversationalMessage drops system placeholders and non-conversation types", () => {
  assert.equal(isConversationalMessage(systemMessage()), false);
  assert.equal(isConversationalMessage(message({ msgType: "recall" })), false);
  assert.equal(isConversationalMessage(message({ msgType: "message_reaction" })), false);
  assert.equal(isConversationalMessage(message({ deleted: true })), false);
  assert.equal(isConversationalMessage(message({ msgType: "mystery_type" })), false);
  assert.equal(isConversationalMessage(message({ msgType: "", senderId: "", senderType: "" })), false);
  assert.equal(isConversationalMessage(message({ msgType: "", senderId: "ou_1", content: "hi" })), true);
  assert.equal(isConversationalMessage(message({ msgType: "text", content: "  " })), false);
  assert.equal(isConversationalMessage(message({ msgType: "image", content: "" })), true);
  for (const msgType of ["text", "image", "file", "post", "interactive", "audio", "media", "sticker", "merge_forward"]) {
    assert.equal(
      isConversationalMessage(message({ msgType, content: msgType === "text" ? "你好" : "[内容]" })),
      true,
      msgType,
    );
  }
});

test("parseIgnoredSenderIds accepts mixed separators and deduplicates", () => {
  const ids = parseIgnoredSenderIds(" ou_a, ou_b;ou_c\nou_d\tou_a；ou_e ");
  assert.deepEqual([...ids].sort(), ["ou_a", "ou_b", "ou_c", "ou_d", "ou_e"]);
  assert.equal(parseIgnoredSenderIds(undefined).size, 0);
  assert.equal(parseIgnoredSenderIds(" , ;\n ").size, 0);
});

test("isIgnoredSender matches open ids exactly", () => {
  const ignored = parseIgnoredSenderIds("ou_noise,ou_other");
  assert.equal(isIgnoredSender(message({ senderId: "ou_noise" }), ignored), true);
  assert.equal(isIgnoredSender(message({ senderId: "ou_peer" }), ignored), false);
  assert.equal(isIgnoredSender(message({ senderId: "" }), ignored), false);
});

test("selectNewReplies and selectInboxCandidates share the unified filter", () => {
  const ignored = parseIgnoredSenderIds("ou_noise");
  const messages = [
    systemMessage({ messageId: "om_sys" }),
    message({ messageId: "om_recall", msgType: "recall" }),
    message({ messageId: "om_unknown", msgType: "mystery" }),
    message({ messageId: "om_noise", senderId: "ou_noise" }),
    message({ messageId: "om_image", msgType: "image", content: "[图片]" }),
    message({ messageId: "om_file", msgType: "file", content: "a.pdf" }),
    message({ messageId: "om_post", msgType: "post", content: "标题" }),
    message({ messageId: "om_card", msgType: "interactive", content: "卡片" }),
  ];
  const replies = selectNewReplies(messages, followup({ baselineMessageIds: [] }), "ou_me", ignored);
  assert.deepEqual(
    replies.map((reply) => reply.messageId),
    ["om_image", "om_file", "om_post", "om_card"],
  );

  const candidates = selectInboxCandidates(messages, {
    myOpenId: "ou_me",
    includeP2p: true,
    includeMentions: true,
    filterBots: true,
    knownIds: new Set<string>(),
    consumedByFollowups: new Set<string>(),
    ignoredSenderIds: ignored,
  });
  assert.deepEqual(
    candidates.map((item) => item.messageId),
    ["om_image", "om_file", "om_post", "om_card"],
  );
  assert.equal(toInboxItem(message({ msgType: "image" }), NOW).msgType, "image");
});

test("follow-up polling silently records filtered messages without waking", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.followups.push(
        followup({ baselineMessageIds: ["om_base"], createdAt: NOW - 60_000 }),
      );
    });
    const wakes: string[] = [];
    const engine = new FollowupEngine({
      store,
      getSettings: async () => settings({ ignoredSenderIds: "ou_noise" }),
      getClient: () =>
        larkClient([
          systemMessage({ messageId: "om_sys_poll" }),
          message({ messageId: "om_recall_poll", msgType: "recall" }),
          message({ messageId: "om_noise_poll", senderId: "ou_noise" }),
          message({ messageId: "om_reply", senderName: "李四", content: "已处理" }),
        ]),
      wake: async (_agentId, text) => {
        wakes.push(text);
      },
      log: () => undefined,
      now: () => NOW,
    });

    await engine.pollOnce();

    assert.equal(wakes.length, 1);
    assert.match(wakes[0] ?? "", /已处理/);
    const saved = store.snapshot().followups[0];
    assert.equal(saved?.replyCount, 1);
    assert.equal(saved?.lastReplyAt, NOW);
    assert.deepEqual([...(saved?.seenMessageIds ?? [])].sort(), [
      "om_noise_poll",
      "om_recall_poll",
      "om_reply",
      "om_sys_poll",
    ]);

    // The next overlapping poll must not wake again or re-count anything.
    await engine.pollOnce();
    assert.equal(wakes.length, 1);
    assert.equal(store.snapshot().followups[0]?.replyCount, 1);
  } finally {
    await cleanup();
  }
});

test("inbox polling silently records non-conversational and ignored messages", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
    });
    const wakes: string[] = [];
    const engine = new InboxEngine({
      store,
      getSettings: async () => settings({ ignoredSenderIds: "ou_noise" }),
      getClient: () =>
        larkClient([
          systemMessage({ messageId: "om_sys_inbox", chatType: "p2p" }),
          message({ messageId: "om_noise_inbox", chatType: "p2p", senderId: "ou_noise" }),
          message({ messageId: "om_unknown_inbox", chatType: "p2p", msgType: "mystery" }),
        ]),
      wake: async (_agentId, text) => {
        wakes.push(text);
      },
      createAgent: async () => ({ agentId: "" }),
      log: () => undefined,
      now: () => NOW,
    });

    await engine.pollOnce();

    const state = store.snapshot();
    assert.equal(state.inboxItems.length, 0);
    assert.equal(wakes.length, 0);
    assert.deepEqual([...state.seenMessageIds].sort(), [
      "om_noise_inbox",
      "om_sys_inbox",
      "om_unknown_inbox",
    ]);
    assert.equal(state.cursors.inbox, NOW);
  } finally {
    await cleanup();
  }
});

test("bot event stream and group bindings drop system events silently", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.groupBindings.push({
        id: "binding_1",
        chatId: "oc_group",
        chatName: "项目群",
        targetAgentId: "agent_bound",
        enabled: true,
        triggerOnMention: true,
        triggerOnAllMessages: true,
        replyMode: "draft_only",
        createdAt: NOW - 1000,
        updatedAt: NOW - 1000,
        lastTriggeredAt: null,
        triggerCount: 0,
      });
    });
    const wakes: Array<{ agentId: string; text: string }> = [];
    const engine = new BotEventEngine({
      store,
      getSettings: async () => settings({ ignoredSenderIds: "ou_noise" }),
      wake: async (agentId, text) => {
        wakes.push({ agentId, text });
      },
      log: () => undefined,
      now: () => NOW,
      coalesceDelayMs: 0,
    });

    const systemEvent = JSON.stringify({
      message_id: "om_evt_system",
      chat_id: "oc_group",
      chat_type: "group",
      sender: { id: "", id_type: "", sender_type: "", tenant_key: "" },
      sender_id: "",
      sender_type: "",
      message_type: "system",
      content: "",
      deleted: false,
    });
    assert.equal(await engine.handleEventLine(systemEvent), false);
    assert.equal(await engine.handleEventLine(systemEvent), false);
    const afterSystem = store.snapshot();
    assert.equal(afterSystem.inboxItems.length, 0);
    assert.equal(afterSystem.seenMessageIds.filter((id) => id === "om_evt_system").length, 1);
    assert.equal(
      store.snapshot().groupBindings.find((binding) => binding.id === "binding_1")?.triggerCount,
      0,
    );

    const recalledEvent = JSON.stringify({
      message_id: "om_evt_recalled",
      chat_id: "oc_group",
      chat_type: "group",
      sender_id: "ou_peer",
      sender_type: "user",
      message_type: "text",
      content: "文本",
      recalled: true,
    });
    assert.equal(await engine.handleEventLine(recalledEvent), false);
    const ignoredEvent = JSON.stringify({
      message_id: "om_evt_ignored",
      chat_id: "oc_group",
      chat_type: "group",
      sender_id: "ou_noise",
      sender_type: "user",
      message_type: "text",
      content: "噪声",
    });
    assert.equal(await engine.handleEventLine(ignoredEvent), false);

    const imageEvent = JSON.stringify({
      message_id: "om_evt_image",
      chat_id: "oc_group",
      chat_type: "group",
      sender_id: "ou_peer",
      sender_type: "user",
      sender_name: "同事",
      message_type: "image",
      content: "[图片]",
    });
    assert.equal(await engine.handleEventLine(imageEvent), true);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]?.agentId, "agent_bound");
    const imageItem = store.snapshot().inboxItems.find((item) => item.messageId === "om_evt_image");
    assert.equal(imageItem?.msgType, "image");
    assert.equal(
      store.snapshot().groupBindings.find((binding) => binding.id === "binding_1")?.triggerCount,
      1,
    );
  } finally {
    await cleanup();
  }
});

test("bot event parsing no longer guesses sender_type user or drops recalled flag", () => {
  const parsed = parseBotMessageEvent(
    JSON.stringify({
      message_id: "om_event",
      chat_id: "oc_group",
      chat_type: "group",
      sender_type: "",
      sender_id: "",
      message_type: "system",
      content: "",
      deleted: true,
    }),
    "ou_me",
  );
  assert.equal(parsed?.senderType, "");
  assert.equal(parsed?.isBot, false);
  assert.equal(parsed?.msgType, "system");
  assert.equal(parsed?.deleted, true);
});

test("store tolerates legacy InboxItem rows without msgType", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const file = join(dir, "state.json");
    const legacyItem: Omit<InboxItem, "msgType"> = {
      messageId: "om_legacy",
      chatId: "oc_chat",
      chatType: "group",
      chatName: "项目群",
      threadId: "",
      senderId: "ou_1",
      senderName: "同事",
      content: "hi",
      createTime: "2026-01-01 10:00",
      seenAt: 1,
      priority: "medium",
      status: "new",
      isMention: true,
      appLink: "",
      dispatchedAt: null,
      dispatchedAgentId: "",
      triagedAt: null,
    };
    await writeFile(
      file,
      JSON.stringify({ version: 1, inboxItems: [legacyItem] }),
      "utf8",
    );
    const loaded = await new FeishuStore(file).load();
    assert.equal(loaded.inboxItems.length, 1);
    assert.equal(loaded.inboxItems[0]?.messageId, "om_legacy");
    assert.equal(loaded.inboxItems[0]?.msgType, undefined);

    const store = new FeishuStore(file);
    await store.load();
    await store.update((draft) => {
      draft.inboxItems.push({ ...legacyItem, messageId: "om_new", msgType: "image" });
    });
    const reloaded = await new FeishuStore(file).load();
    assert.equal(
      reloaded.inboxItems.find((item) => item.messageId === "om_new")?.msgType,
      "image",
    );
  } finally {
    await cleanup();
  }
});
