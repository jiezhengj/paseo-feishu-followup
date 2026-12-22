import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { BotEventEngine } from "../server/bot-event-engine.ts";
import {
  buildReplyWakeText,
  sortMessagesChronologically,
} from "../server/followup-engine.ts";
import { buildBindingBatchWakePrompt } from "../server/inbox-engine.ts";
import { FeishuStore } from "../server/store.ts";
import { followup, message, settings, tempDir } from "./helpers.ts";
import type { GroupBinding } from "../shared/types.ts";

const NOW = 1_700_000_000_000;

function eventLine(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    chat_id: "oc_group",
    chat_type: "group",
    sender_id: "ou_peer",
    sender_type: "user",
    content: "消息",
    create_time: "1700000000000",
    ...overrides,
  });
}

function binding(overrides: Partial<GroupBinding> = {}): GroupBinding {
  return {
    id: "binding_1",
    chatId: "oc_group",
    chatName: "项目群",
    triggerOnAllMessages: true,
    triggerOnMention: true,
    enabled: true,
    replyMode: "draft_only",
    targetAgentId: "agent_bound",
    createdAt: NOW,
    updatedAt: NOW,
    lastTriggeredAt: null,
    triggerCount: 0,
    ...overrides,
  };
}

test("BotEventEngine coalesces consecutive follow-up replies into one ordered wake-up", async () => {
  const { dir, cleanup } = await tempDir();
  const wakes: Array<{ agentId: string; text: string }> = [];
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.followups = [
        followup({
          chatId: "oc_group",
          botBacked: true,
          baselineMessageIds: [],
          seenMessageIds: [],
          threadId: "omt_1",
        }),
      ];
    });
    const botEngine = new BotEventEngine({
      store,
      getSettings: async () => settings(),
      wake: async (agentId, text) => {
        wakes.push({ agentId, text });
      },
      log: () => undefined,
      now: () => NOW,
    });

    // Deliberately fed out of chronological order, plus a duplicate delivery.
    await botEngine.handleEventLine(
      eventLine({ message_id: "om_3", thread_id: "omt_1", content: "第三条", create_time: "1700000003000" }),
    );
    await botEngine.handleEventLine(
      eventLine({ message_id: "om_1", thread_id: "omt_1", content: "第一条", create_time: "1700000001000" }),
    );
    await botEngine.handleEventLine(
      eventLine({ message_id: "om_2", thread_id: "omt_1", content: "第二条", create_time: "1700000002000" }),
    );
    await botEngine.handleEventLine(
      eventLine({ message_id: "om_2", thread_id: "omt_1", content: "第二条", create_time: "1700000002000" }),
    );
    assert.equal(wakes.length, 0, "debounce window must hold the wake-up");
    assert.equal(store.snapshot().followups[0]?.replyCount, 0);

    await botEngine.flushPending();
    assert.equal(wakes.length, 1, "3 coalesced replies wake the agent exactly once");
    const text = wakes[0]?.text ?? "";
    assert.match(text, /收到 3 条新回复/);
    const first = text.indexOf("第一条");
    const second = text.indexOf("第二条");
    const third = text.indexOf("第三条");
    assert.ok(first >= 0 && second > first && third > second, "replies must be ordered oldest-first");
    assert.equal(store.snapshot().followups[0]?.replyCount, 3);
    assert.deepEqual(
      [...(store.snapshot().followups[0]?.seenMessageIds ?? [])].sort(),
      ["om_1", "om_2", "om_3"],
    );
    await botEngine.flushPending();
    assert.equal(wakes.length, 1, "flushing an empty buffer is a no-op");
  } finally {
    await cleanup();
  }
});

test("BotEventEngine coalesces bound-group messages into one wake and skips Step 3 duplicates", async () => {
  const { dir, cleanup } = await tempDir();
  const wakes: Array<{ agentId: string; text: string }> = [];
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.groupBindings = [binding({ triggerOnAllMessages: true })];
    });
    const botEngine = new BotEventEngine({
      store,
      getSettings: async () => settings({ inboxEnabled: true }),
      wake: async (agentId, text) => {
        wakes.push({ agentId, text });
      },
      log: () => undefined,
      now: () => NOW,
    });

    await botEngine.handleEventLine(
      eventLine({ message_id: "om_b", content: "稍后回复你", create_time: "1700000002000" }),
    );
    await botEngine.handleEventLine(
      eventLine({ message_id: "om_a", content: "在吗", create_time: "1700000001000" }),
    );
    await botEngine.handleEventLine(
      eventLine({ message_id: "om_a", content: "在吗", create_time: "1700000001000" }),
    );

    assert.equal(wakes.length, 0, "messages must wait for the debounce window");
    assert.equal(store.snapshot().inboxItems.length, 0, "no card leaks into the inbox before flush");
    assert.equal(store.snapshot().groupBindings[0]?.triggerCount, 0);

    await botEngine.flushPending();
    assert.equal(wakes.length, 1, "2 distinct messages wake the bound agent exactly once");
    const text = wakes[0]?.text ?? "";
    assert.equal(wakes[0]?.agentId, "agent_bound");
    assert.match(text, /收到 2 条新消息/);
    assert.ok(text.indexOf("在吗") >= 0 && text.indexOf("在吗") < text.indexOf("稍后回复你"));
    const items = store.snapshot().inboxItems;
    assert.equal(items.length, 2, "each message lands once in inboxItems (never double-fed by Step 3)");
    assert.ok(items.every((item) => item.dispatchedAgentId === "agent_bound" && item.dispatchedAt === NOW));
    const saved = store.snapshot().groupBindings[0];
    assert.equal(saved?.triggerCount, 2);
    assert.equal(saved?.lastTriggeredAt, NOW);
  } finally {
    await cleanup();
  }
});

test("a continuous stream flushes when coalesceMaxWaitMs is reached", async () => {
  const { dir, cleanup } = await tempDir();
  const wakes: Array<{ agentId: string; text: string }> = [];
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.groupBindings = [binding({ triggerOnAllMessages: true })];
    });
    const botEngine = new BotEventEngine({
      store,
      getSettings: async () => settings(),
      wake: async (agentId, text) => {
        wakes.push({ agentId, text });
      },
      log: () => undefined,
      now: () => NOW,
      coalesceDelayMs: 300,
      coalesceMaxWaitMs: 80,
    });
    await botEngine.handleEventLine(
      eventLine({ message_id: "om_1", content: "一", create_time: "1700000001000" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    await botEngine.handleEventLine(
      eventLine({ message_id: "om_2", content: "二", create_time: "1700000002000" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    await botEngine.handleEventLine(
      eventLine({ message_id: "om_3", content: "三", create_time: "1700000003000" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(wakes.length, 1, "maxWait must force a flush even while the debounce keeps resetting");
    assert.match(wakes[0]?.text ?? "", /收到 3 条新消息/);
    assert.equal(store.snapshot().groupBindings[0]?.triggerCount, 3);
    botEngine.stop();
  } finally {
    await cleanup();
  }
});

test("batch wake prompts order messages oldest-first and show up to 20 full bodies", async () => {
  const reversed = [
    message({ messageId: "om_c", createTime: "2026-01-01 10:02" }),
    message({ messageId: "om_a", createTime: "2026-01-01 10:00" }),
    message({ messageId: "om_b", createTime: "2026-01-01 10:01" }),
  ];
  const ordered = sortMessagesChronologically(reversed);
  assert.deepEqual(
    ordered.map((item) => item.messageId),
    ["om_a", "om_b", "om_c"],
  );
  // Millisecond epoch timestamps sort the same way.
  const byMs = sortMessagesChronologically([
    message({ messageId: "om_late", createTime: "1700000009000" }),
    message({ messageId: "om_early", createTime: "1700000001000" }),
  ]);
  assert.deepEqual(
    byMs.map((item) => item.messageId),
    ["om_early", "om_late"],
  );

  const eight = reversed.concat(
    Array.from({ length: 5 }, (_, index) =>
      message({ messageId: `om_4_${index}`, content: `补充 ${index}`, createTime: `2026-01-01 10:0${index + 4}` }),
    ),
  );
  const wake8 = buildReplyWakeText(
    followup({ label: "跟进", createdAt: NOW - 60_000 }),
    eight,
    NOW,
  );
  for (let index = 0; index < 5; index += 1) {
    assert.match(wake8, new RegExp(`补充 ${index}`));
  }
  assert.doesNotMatch(wake8, /另有/);
  assert.ok(wake8.indexOf("om_a") < wake8.indexOf("om_c"));

  const twentyFive = Array.from({ length: 25 }, (_, index) =>
    message({
      messageId: `om_${String(index).padStart(2, "0")}`,
      content: `正文-${index}`,
      createTime: new Date(Date.UTC(2026, 0, 1, 10, 0, index)).toISOString(),
    }),
  ).reverse();
  const wake25 = buildReplyWakeText(followup({ label: "跟进", createdAt: NOW - 60_000 }), twentyFive, NOW);
  assert.match(wake25, /正文-19/);
  assert.doesNotMatch(wake25, /正文-20/);
  assert.match(wake25, /另有 5 条新回复/);

  const batch = buildBindingBatchWakePrompt(
    twentyFive.slice(0, 22).map((item) => ({
      messageId: item.messageId,
      chatId: "oc_group",
      chatType: "group",
      chatName: "项目群",
      senderId: item.senderId,
      senderName: item.senderName,
      content: item.content,
      createTime: item.createTime,
      threadId: "",
      appLink: "",
      isMention: false,
      priority: "low" as const,
      status: "new" as const,
      seenAt: NOW,
      dispatchedAt: null,
      dispatchedAgentId: "",
      triagedAt: null,
    })),
    binding({ triggerOnAllMessages: true }),
  );
  assert.match(batch, /收到 22 条新消息/);
  assert.match(batch, /另有 2 条新消息未展开/);
  assert.ok(batch.indexOf("正文-3") >= 0 && batch.indexOf("正文-3") < batch.indexOf("正文-19"));
  assert.doesNotMatch(batch, /正文-2(?!\d)/);
  assert.doesNotMatch(batch, /正文-23/);
  assert.doesNotMatch(batch, /正文-24/);
});
