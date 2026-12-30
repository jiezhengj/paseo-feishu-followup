import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  FollowupEngine,
  buildReplyWakeText,
  formatAge,
  isFollowupTimedOut,
  isOwnMessage,
  matchesFollowup,
  selectNewReplies,
  shouldPollFollowups,
} from "../server/followup-engine.ts";
import type { LarkClient } from "../server/lark-client.ts";
import { FeishuStore } from "../server/store.ts";
import { followup, larkIdentity, message, settings, tempDir } from "./helpers.ts";

const NOW = 10_000_000_000;

function fakeClient(messages: Parameters<typeof selectNewReplies>[0]): LarkClient {
  return {
    whoami: async () => larkIdentity({ userName: "我", openId: "ou_me" }),
    autoIdentity: async () => larkIdentity({ identity: "bot" }),
    listChatMessages: async () => [...messages],
    listThreadMessages: async () => [...messages],
    getChatInfo: async () => ({ chatMode: "", name: "", groupMessageType: "" }),
    getMessages: async () => [],
    searchMessages: async () => [],
    getMessagesReadStatus: async () => null,
  };
}

test("shouldPollFollowups needs the feature and at least one active follow-up", () => {
  assert.equal(shouldPollFollowups(settings(), 0), false);
  assert.equal(shouldPollFollowups(settings({ followupEnabled: false }), 3), false);
  assert.equal(shouldPollFollowups(settings(), 1), true);
});

test("isOwnMessage only matches a known open id", () => {
  const own = message({ senderId: "ou_me" });
  assert.equal(isOwnMessage(own, "ou_me"), true);
  assert.equal(isOwnMessage(own, ""), false);
  assert.equal(isOwnMessage(message({ senderId: "ou_other" }), "ou_me"), false);
});

test("matchesFollowup respects the thread filter", () => {
  const item = followup({ threadId: "omt_1" });
  assert.equal(matchesFollowup(message({ threadId: "omt_1" }), item), true);
  assert.equal(matchesFollowup(message({ threadId: "omt_2" }), item), false);
  assert.equal(matchesFollowup(message({ threadId: "" }), followup({ threadId: "" })), true);
});

test("selectNewReplies drops baseline, seen, own and deleted messages", () => {
  const item = followup({ baselineMessageIds: ["om_base"], seenMessageIds: ["om_seen"] });
  const replies = selectNewReplies(
    [
      message({ messageId: "om_base" }),
      message({ messageId: "om_seen" }),
      message({ messageId: "om_me", senderId: "ou_me" }),
      message({ messageId: "om_deleted", deleted: true }),
      message({ messageId: "om_other_thread", threadId: "omt_other" }),
      message({ messageId: "om_new" }),
    ],
    item,
    "ou_me",
  );
  assert.deepEqual(
    replies.map((reply) => reply.messageId),
    ["om_new"],
  );
});

test("isFollowupTimedOut honors the switch and only fires once", () => {
  const item = followup({ createdAt: NOW - 5 * 60 * 60 * 1000 });
  assert.equal(isFollowupTimedOut(item, NOW, 3, true), true);
  assert.equal(isFollowupTimedOut(item, NOW, 3, false), false);
  assert.equal(isFollowupTimedOut({ ...item, timeoutNotifiedAt: 1 }, NOW, 3, true), false);
  assert.equal(isFollowupTimedOut({ ...item, status: "closed" }, NOW, 3, true), false);
  assert.equal(
    isFollowupTimedOut(followup({ createdAt: NOW - 60 * 1000 }), NOW, 3, true),
    false,
  );
});

test("formatAge picks minutes, hours and days", () => {
  assert.equal(formatAge(NOW - 5 * 60 * 1000, NOW), "5 分钟");
  assert.equal(formatAge(NOW - 3 * 60 * 60 * 1000, NOW), "3 小时");
  assert.equal(formatAge(NOW - 3 * 24 * 60 * 60 * 1000, NOW), "3 天");
});

test("wake text quotes senders and truncates long content", () => {
  const text = buildReplyWakeText(
    followup({ chatName: "项目群" }),
    [
      message({ messageId: "om_1", senderName: "李四", content: "x".repeat(500) }),
      message({ messageId: "om_2", senderName: "王五", content: "好的" }),
    ],
    NOW,
  );
  assert.match(text, /李四/);
  assert.match(text, /王五/);
  assert.match(text, /2 条新回复/);
  assert.ok(text.length < 1200);
});

test("engine does not schedule anything without active follow-ups", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    let clientCalls = 0;
    const engine = new FollowupEngine({
      store,
      getSettings: async () => settings(),
      getClient: () => {
        clientCalls += 1;
        return fakeClient([]);
      },
      wake: async () => undefined,
      log: () => undefined,
      now: () => NOW,
    });
    engine.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(engine.isScheduled(), false);
    await engine.pollOnce();
    assert.equal(clientCalls, 0);
    engine.stop();
  } finally {
    await cleanup();
  }
});

test("engine wakes the target once per new reply", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.followups.push(
        followup({ baselineMessageIds: ["om_base"], createdAt: NOW - 60_000 }),
      );
    });
    const wakes: { agentId: string; text: string }[] = [];
    const engine = new FollowupEngine({
      store,
      getSettings: async () => settings(),
      getClient: () =>
        fakeClient([
          message({ messageId: "om_reply", senderName: "李四", content: "已处理" }),
          message({ messageId: "om_me", senderId: "ou_me" }),
        ]),
      wake: async (agentId, text) => {
        wakes.push({ agentId, text });
      },
      log: () => undefined,
      now: () => NOW,
    });

    await engine.pollOnce();
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]?.agentId, "agent_target");
    assert.match(wakes[0]?.text ?? "", /已处理/);
    const updated = store.snapshot().followups[0];
    assert.equal(updated?.replyCount, 1);
    assert.deepEqual(updated?.seenMessageIds, ["om_reply"]);
    assert.equal(updated?.lastReplyAt, NOW);

    await engine.pollOnce();
    assert.equal(wakes.length, 1);
  } finally {
    await cleanup();
  }
});

test("engine notifies a timeout once and stops watching", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const old = 1_000_000;
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.followups.push(followup({ createdAt: old, baselineMessageIds: [] }));
    });
    const wakes: string[] = [];
    const engine = new FollowupEngine({
      store,
      getSettings: async () => settings({ followupTimeoutHours: 3 }),
      getClient: () => fakeClient([]),
      wake: async (_agentId, text) => {
        wakes.push(text);
      },
      log: () => undefined,
      now: () => NOW,
    });

    await engine.pollOnce();
    assert.equal(wakes.length, 1);
    assert.match(wakes[0] ?? "", /3 小时/);
    const updated = store.snapshot().followups[0];
    assert.equal(updated?.status, "timed_out");
    assert.equal(updated?.timeoutNotifiedAt, NOW);

    await engine.pollOnce();
    assert.equal(wakes.length, 1);
  } finally {
    await cleanup();
  }
});

test("quiet hours pause follow-up polling only when asked to", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.followups.push(followup());
    });
    let calls = 0;
    const makeEngine = (pause: boolean) =>
      new FollowupEngine({
        store,
        getSettings: async () =>
          settings({
            quietHoursEnabled: true,
            quietHoursStart: "00:00",
            quietHoursEnd: "23:59",
            quietHoursPauseFollowup: pause,
          }),
        getClient: () => {
          calls += 1;
          return fakeClient([]);
        },
        wake: async () => undefined,
        log: () => undefined,
        now: () => NOW,
      });

    await makeEngine(true).pollOnce();
    assert.equal(calls, 0);
    await makeEngine(false).pollOnce();
    assert.equal(calls, 1);
  } finally {
    await cleanup();
  }
});

test("thread follow-ups read the thread endpoint instead of the chat listing", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.followups.push(followup({ threadId: "omt_1", baselineMessageIds: ["om_base"], createdAt: NOW - 60_000 }));
    });
    let chatCalls = 0;
    let threadCalls = 0;
    const wakes: Array<{ agentId: string; text: string }> = [];
    const engine = new FollowupEngine({
      store,
      getSettings: async () => settings(),
      getClient: () => ({
        whoami: async () => larkIdentity({ userName: "我", openId: "ou_me" }),
    autoIdentity: async () => larkIdentity({ identity: "bot" }),
        listChatMessages: async () => {
          chatCalls += 1;
          return [];
        },
        listThreadMessages: async () => {
          threadCalls += 1;
          return [
            message({ messageId: "om_reply", threadId: "omt_1", content: "话题里的回复" }),
            message({ messageId: "om_base", threadId: "omt_1" }),
          ];
        },
        getChatInfo: async () => ({ chatMode: "", name: "", groupMessageType: "" }),
    getMessages: async () => [],
    searchMessages: async () => [],
        getMessagesReadStatus: async () => null,
      }),
      wake: async (agentId, text) => {
        wakes.push({ agentId, text });
      },
      log: () => undefined,
      now: () => NOW,
    });

    await engine.pollOnce();
    assert.equal(chatCalls, 0);
    assert.equal(threadCalls, 1);
    assert.equal(wakes.length, 1);
    assert.match(wakes[0]?.text ?? "", /话题里的回复/);
  } finally {
    await cleanup();
  }
});

test("selectNewReplies includes bot replies by default and filters them when enabled", () => {
  const messages = [
    message({ messageId: "om_human", isBot: false }),
    message({ messageId: "om_bot", isBot: true }),
  ];
  const item = followup({ baselineMessageIds: [] });
  assert.deepEqual(
    selectNewReplies(messages, item, "ou_me").map((entry) => entry.messageId),
    ["om_human", "om_bot"],
  );
  assert.deepEqual(
    selectNewReplies(messages, item, "ou_me", new Set(), true).map((entry) => entry.messageId),
    ["om_human"],
  );
});
