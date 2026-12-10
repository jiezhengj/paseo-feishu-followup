import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  InboxEngine,
  buildTriagePrompt,
  inboxPriorityFor,
  isBotMessage,
  selectInboxCandidates,
  toInboxItem,
} from "../server/inbox-engine.ts";
import type { LarkClient } from "../server/lark-client.ts";
import { FeishuStore } from "../server/store.ts";
import { followup, message, settings, tempDir } from "./helpers.ts";

const NOW = 20_000_000_000;

test("isBotMessage detects agent senders and bot kinds", () => {
  assert.equal(isBotMessage(message({ senderType: "app" })), true);
  assert.equal(isBotMessage(message({ isBot: true })), true);
  assert.equal(isBotMessage(message({ senderType: "user" })), false);
});

test("p2p messages are high priority and group mentions are medium", () => {
  assert.equal(inboxPriorityFor(message({ chatType: "p2p" })), "high");
  assert.equal(inboxPriorityFor(message({ chatType: "group" })), "medium");
});

test("toInboxItem marks non p2p chats as mentions", () => {
  assert.equal(toInboxItem(message({ chatType: "group" }), NOW).isMention, true);
  assert.equal(toInboxItem(message({ chatType: "p2p" }), NOW).isMention, false);
  assert.equal(toInboxItem(message(), NOW).seenAt, NOW);
});

test("candidates drop own, known, consumed and deleted messages", () => {
  const known = new Set(["om_known"]);
  const consumed = new Set(["om_followup"]);
  const result = selectInboxCandidates(
    [
      message({ messageId: "om_me", senderId: "ou_me" }),
      message({ messageId: "om_known" }),
      message({ messageId: "om_followup" }),
      message({ messageId: "om_deleted", deleted: true }),
      message({ messageId: "om_ok" }),
      message({ messageId: "om_ok" }),
    ],
    {
      myOpenId: "ou_me",
      includeP2p: true,
      includeMentions: true,
      filterBots: true,
      knownIds: known,
      consumedByFollowups: consumed,
    },
  );
  assert.deepEqual(
    result.map((item) => item.messageId),
    ["om_ok"],
  );
});

test("candidates honor the p2p and mention switches", () => {
  const base = {
    myOpenId: "ou_me",
    filterBots: false,
    knownIds: new Set<string>(),
    consumedByFollowups: new Set<string>(),
  };
  const p2p = message({ messageId: "om_p2p", chatType: "p2p" });
  const group = message({ messageId: "om_group", chatType: "group" });

  assert.deepEqual(
    selectInboxCandidates([p2p, group], {
      ...base,
      includeP2p: true,
      includeMentions: false,
    }).map((item) => item.messageId),
    ["om_p2p"],
  );
  assert.deepEqual(
    selectInboxCandidates([p2p, group], {
      ...base,
      includeP2p: false,
      includeMentions: true,
    }).map((item) => item.messageId),
    ["om_group"],
  );
});

test("candidates can include bot messages when filtering is off", () => {
  const bot = message({ messageId: "om_bot", senderType: "app" });
  const base = {
    myOpenId: "ou_me",
    includeP2p: true,
    includeMentions: true,
    knownIds: new Set<string>(),
    consumedByFollowups: new Set<string>(),
  };
  assert.equal(
    selectInboxCandidates([bot], { ...base, filterBots: true }).length,
    0,
  );
  assert.equal(
    selectInboxCandidates([bot], { ...base, filterBots: false }).length,
    1,
  );
});

test("triage prompt lists the messages with their priority", () => {
  const prompt = buildTriagePrompt([
    toInboxItem(message({ messageId: "om_1", chatName: "私聊", chatType: "p2p" }), NOW),
  ]);
  assert.match(prompt, /私聊/);
  assert.match(prompt, /高/);
  assert.match(prompt, /不要/);
});

function fakeClient(messages: Awaited<ReturnType<LarkClient["searchMessages"]>>): {
  client: LarkClient;
  calls: number;
} {
  const state = { calls: 0 };
  return {
    get calls() {
      return state.calls;
    },
    client: {
      whoami: async () => ({
        profile: "",
        appId: "",
        brand: "feishu",
        identity: "user",
        tokenStatus: "ready",
        userName: "我",
        openId: "ou_me",
      }),
      getChatInfo: async () => ({ chatMode: "", name: "", groupMessageType: "" }),
      getMessages: async () => [],
      listChatMessages: async () => [],
      listThreadMessages: async () => [],
      searchMessages: async () => {
        state.calls += 1;
        return [...messages];
      },
      getMessagesReadStatus: async () => null,
    },
  };
}

test("inbox does not poll while the feature is off", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    const fake = fakeClient([]);
    const engine = new InboxEngine({
      store,
      getSettings: async () => settings({ inboxEnabled: false }),
      getClient: () => fake.client,
      wake: async () => undefined,
      createAgent: async () => ({ agentId: "" }),
      log: () => undefined,
      now: () => NOW,
    });
    await engine.pollOnce();
    assert.equal(fake.calls, 0);
    assert.equal(engine.isScheduled(), false);
  } finally {
    await cleanup();
  }
});

test("inbox does not poll during quiet hours", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    const fake = fakeClient([]);
    const engine = new InboxEngine({
      store,
      getSettings: async () =>
        settings({
          quietHoursEnabled: true,
          quietHoursStart: "00:00",
          quietHoursEnd: "23:59",
        }),
      getClient: () => fake.client,
      wake: async () => undefined,
      createAgent: async () => ({ agentId: "" }),
      log: () => undefined,
      now: () => NOW,
    });
    await engine.pollOnce();
    assert.equal(fake.calls, 0);
  } finally {
    await cleanup();
  }
});

test("inbox stores new direct messages and skips follow-up owned ids", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.followups.push(
        followup({ baselineMessageIds: ["om_followup"], seenMessageIds: ["om_followup_reply"] }),
      );
    });
    const fake = fakeClient([
      message({ messageId: "om_owned", chatType: "p2p" }),
      message({ messageId: "om_bot", chatType: "p2p", senderType: "app" }),
    ]);
    const wakes: string[] = [];
    const engine = new InboxEngine({
      store,
      getSettings: async () => settings(),
      getClient: () => fake.client,
      wake: async (_agentId, text) => {
        wakes.push(text);
      },
      createAgent: async () => ({ agentId: "agent_new" }),
      log: () => undefined,
      now: () => NOW,
    });

    await engine.pollOnce();
    const state = store.snapshot();
    assert.deepEqual(
      state.inboxItems.map((item) => item.messageId),
      ["om_owned"],
    );
    assert.equal(state.inboxItems[0]?.priority, "high");
    assert.equal(wakes.length, 0);
    assert.equal(state.cursors.inbox, NOW);
  } finally {
    await cleanup();
  }
});

test("auto triage wakes the configured agent once and stamps items", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
    });
    const fake = fakeClient([message({ messageId: "om_p2p", chatType: "p2p", content: "在吗" })]);
    const wakes: { agentId: string; text: string }[] = [];
    const engine = new InboxEngine({
      store,
      getSettings: async () =>
        settings({
          inboxAutoTriageEnabled: true,
          inboxAutoTriageTargetAgentId: "agent_triage",
        }),
      getClient: () => fake.client,
      wake: async (agentId, text) => {
        wakes.push({ agentId, text });
      },
      createAgent: async () => ({ agentId: "agent_new" }),
      log: () => undefined,
      now: () => NOW,
    });

    await engine.pollOnce();
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]?.agentId, "agent_triage");
    assert.match(wakes[0]?.text ?? "", /在吗/);
    assert.equal(store.snapshot().inboxItems[0]?.triagedAt, NOW);

    await engine.pollOnce();
    assert.equal(wakes.length, 1);
    assert.equal(store.snapshot().inboxItems.length, 1);
  } finally {
    await cleanup();
  }
});

test("auto triage ignores medium priority mentions", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
    });
    const fake = fakeClient([message({ messageId: "om_mention", chatType: "group" })]);
    const wakes: string[] = [];
    const engine = new InboxEngine({
      store,
      getSettings: async () =>
        settings({
          inboxAutoTriageEnabled: true,
          inboxAutoTriageTargetAgentId: "agent_triage",
        }),
      getClient: () => fake.client,
      wake: async (_agentId, text) => {
        wakes.push(text);
      },
      createAgent: async () => ({ agentId: "" }),
      log: () => undefined,
      now: () => NOW,
    });

    await engine.pollOnce();
    assert.equal(wakes.length, 0);
    assert.equal(store.snapshot().inboxItems.length, 1);
    assert.equal(store.snapshot().inboxItems[0]?.triagedAt, null);
  } finally {
    await cleanup();
  }
});

test("repeated polls do not duplicate the same message", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.inboxItems.push({
        messageId: "om_seen",
        chatId: "oc",
        chatType: "p2p",
        chatName: "",
        threadId: "",
        senderId: "ou_x",
        senderName: "旧消息",
        content: "old",
        createTime: "",
        seenAt: NOW - 60 * 1000,
        priority: "high",
        status: "new",
        isMention: false,
        appLink: "",
        dispatchedAt: null,
        dispatchedAgentId: "",
        triagedAt: null,
      });
    });
    const fake = fakeClient([
      message({ messageId: "om_fresh", chatType: "p2p" }),
      message({ messageId: "om_seen", chatType: "p2p" }),
    ]);
    const engine = new InboxEngine({
      store,
      getSettings: async () => settings({ inboxRetentionDays: 7 }),
      getClient: () => fake.client,
      wake: async () => undefined,
      createAgent: async () => ({ agentId: "" }),
      log: () => undefined,
      now: () => NOW,
    });

    await engine.pollOnce();
    await engine.pollOnce();
    const ids = store.snapshot().inboxItems.map((item) => item.messageId);
    assert.deepEqual(ids, ["om_seen", "om_fresh"]);
  } finally {
    await cleanup();
  }
});
