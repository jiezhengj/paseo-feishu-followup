import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { BotEventEngine } from "../server/bot-event-engine.ts";
import {
  FollowupEngine,
  selectNewReplies,
  selectSilentlyIgnoredReplies,
} from "../server/followup-engine.ts";
import type { LarkClient, SearchMessagesInput } from "../server/lark-client.ts";
import { parseIgnoredSenderIds } from "../server/message-filter.ts";
import { FeishuStore } from "../server/store.ts";
import type { GroupBinding, StoredState } from "../shared/types.ts";
import { followup, larkIdentity, message, settings, tempDir } from "./helpers.ts";

const NOW = 20_000_000_000;

function systemMessage() {
  return message({
    messageId: "om_system",
    msgType: "system",
    senderId: "",
    senderName: "",
    senderType: "",
    isBot: false,
    content: "",
  });
}

function botMessage(overrides: Parameters<typeof message>[0] = {}) {
  return message({
    messageId: "om_bot",
    senderId: "ou_app",
    senderName: "智能助手",
    senderType: "app",
    isBot: true,
    content: "机器人通知",
    ...overrides,
  });
}

function binding(overrides: Partial<GroupBinding> = {}): GroupBinding {
  return {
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
    ...overrides,
  };
}

function eventLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    message_id: "om_event",
    chat_id: "oc_group",
    chat_type: "group",
    sender_id: "ou_app",
    sender_name: "智能助手",
    sender_type: "app",
    message_type: "text",
    content: "机器人事件",
    create_time: "1700000000000",
    ...overrides,
  });
}

function fakeClient(messages: Parameters<typeof selectNewReplies>[0]): LarkClient {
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

test("unified selectors always drop system and ignored senders while gating bot replies", () => {
  const messages = [
    systemMessage(),
    message({ messageId: "om_noise", senderId: "ou_noise" }),
    botMessage(),
    message({ messageId: "om_human" }),
  ];
  const ignored = parseIgnoredSenderIds("ou_noise");
  const item = followup({ baselineMessageIds: [] });

  assert.deepEqual(
    selectNewReplies(messages, item, "ou_me", ignored).map((entry) => entry.messageId),
    ["om_bot", "om_human"],
  );
  assert.deepEqual(
    selectSilentlyIgnoredReplies(messages, item, "ou_me", ignored).map((entry) => entry.messageId),
    ["om_system", "om_noise"],
  );

  assert.deepEqual(
    selectNewReplies(messages, item, "ou_me", ignored, true).map((entry) => entry.messageId),
    ["om_human"],
  );
  assert.deepEqual(
    selectSilentlyIgnoredReplies(messages, item, "ou_me", ignored, true).map(
      (entry) => entry.messageId,
    ),
    ["om_system", "om_noise", "om_bot"],
  );
});

test("follow-up polling wakes on bot replies by default and filters them when enabled", async () => {
  for (const filterBots of [false, true]) {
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
        getSettings: async () =>
          settings({ followupFilterBots: filterBots, ignoredSenderIds: "ou_noise" }),
        getClient: () =>
          fakeClient([
            systemMessage(),
            message({ messageId: "om_noise", senderId: "ou_noise", content: "噪声" }),
            botMessage(),
            message({ messageId: "om_human", content: "人工回复" }),
          ]),
        wake: async (_agentId, text) => {
          wakes.push(text);
        },
        log: () => undefined,
        now: () => NOW,
      });

      await engine.pollOnce();

      assert.equal(wakes.length, 1);
      const text = wakes[0] ?? "";
      assert.match(text, /人工回复/);
      if (filterBots) {
        assert.doesNotMatch(text, /机器人通知/);
      } else {
        assert.match(text, /机器人通知/);
      }
      assert.doesNotMatch(text, /噪声/);
      const saved = store.snapshot().followups[0];
      assert.equal(saved?.replyCount, filterBots ? 1 : 2);
      assert.deepEqual([...(saved?.seenMessageIds ?? [])].sort(), [
        "om_bot",
        "om_human",
        "om_noise",
        "om_system",
      ]);
    } finally {
      await cleanup();
    }
  }
});

test("follow-up batch search toggles excludeBotSender with followupFilterBots", async () => {
  for (const filterBots of [false, true]) {
    const { dir, cleanup } = await tempDir();
    const searches: SearchMessagesInput[] = [];
    try {
      const store = new FeishuStore(join(dir, "state.json"), () => NOW);
      await store.update((draft) => {
        draft.meta.myOpenId = "ou_me";
        draft.followups = [
          followup({
            id: "f1",
            chatId: "oc_a",
            threadId: "",
            createdAt: NOW - 60_000,
            baselineMessageIds: ["om_a0"],
          }),
          followup({
            id: "f2",
            chatId: "oc_b",
            threadId: "",
            createdAt: NOW - 60_000,
            baselineMessageIds: ["om_b0"],
          }),
        ];
      });
      const client = {
        whoami: async () => larkIdentity({ openId: "ou_me" }),
        searchMessageIds: async (input: SearchMessagesInput) => {
          searches.push(input);
          return [];
        },
        getMessages: async () => [],
        listChatMessages: async () => [],
      } as unknown as LarkClient;
      const engine = new FollowupEngine({
        store,
        getSettings: async () => settings({ followupFilterBots: filterBots }),
        getClient: () => client,
        wake: async () => undefined,
        log: () => undefined,
        now: () => NOW,
      });

      await engine.pollOnce();

      assert.equal(searches.length, 1);
      assert.equal(searches[0]?.excludeBotSender, filterBots);
    } finally {
      await cleanup();
    }
  }
});

async function seedState(
  seed: (draft: StoredState) => void,
): Promise<{ store: FeishuStore; cleanup: () => Promise<void> }> {
  const { dir, cleanup } = await tempDir();
  const store = new FeishuStore(join(dir, "state.json"), () => NOW);
  await store.load();
  await store.update((draft) => {
    draft.meta.myOpenId = "ou_me";
    seed(draft);
  });
  return { store, cleanup };
}

test("bot event follow-up branch honors followupFilterBots", async () => {
  for (const filterBots of [false, true]) {
    const { store, cleanup } = await seedState((draft) => {
      draft.followups = [
        followup({
          chatId: "oc_group",
          chatType: "group",
          botBacked: true,
          baselineMessageIds: [],
          seenMessageIds: [],
          threadId: "omt_1",
        }),
      ];
    });
    const wakes: Array<{ agentId: string; text: string }> = [];
    try {
      const engine = new BotEventEngine({
        store,
        getSettings: async () =>
          settings({
            followupFilterBots: filterBots,
            inboxEnabled: false,
          }),
        wake: async (agentId, text) => {
          wakes.push({ agentId, text });
        },
        log: () => undefined,
        now: () => NOW,
        coalesceDelayMs: 0,
      });

      const delivered = await engine.handleEventLine(eventLine({ thread_id: "omt_1" }));

      assert.equal(delivered, !filterBots);
      assert.equal(wakes.length, filterBots ? 0 : 1);
      assert.equal(store.snapshot().followups[0]?.replyCount, filterBots ? 0 : 1);
    } finally {
      await cleanup();
    }
  }
});

test("group binding accepts bot events by default and filters them with inboxFilterBots", async () => {
  for (const filterBots of [false, true]) {
    const { store, cleanup } = await seedState((draft) => {
      draft.groupBindings = [binding()];
    });
    const wakes: Array<{ agentId: string; text: string }> = [];
    try {
      const engine = new BotEventEngine({
        store,
        getSettings: async () =>
          settings({
            inboxFilterBots: filterBots,
            inboxEnabled: true,
            inboxIncludeMentions: true,
            inboxIncludeGroupMessages: true,
          }),
        wake: async (agentId, text) => {
          wakes.push({ agentId, text });
        },
        log: () => undefined,
        now: () => NOW,
        coalesceDelayMs: 10,
      });

      const delivered = await engine.handleEventLine(eventLine());

      if (!filterBots) {
        await engine.flushPending();
        assert.equal(delivered, true);
        assert.equal(wakes.length, 1);
        assert.equal(wakes[0]?.agentId, "agent_bound");
        assert.match(wakes[0]?.text ?? "", /机器人事件/);
        assert.equal(
          store.snapshot().inboxItems.find((item) => item.messageId === "om_event")?.msgType,
          "text",
        );
        assert.equal(store.snapshot().groupBindings[0]?.triggerCount, 1);
      } else {
        await engine.flushPending();
        assert.equal(delivered, false);
        assert.equal(wakes.length, 0);
        assert.equal(store.snapshot().inboxItems.length, 0);
        assert.equal(store.snapshot().groupBindings[0]?.triggerCount, 0);
      }
    } finally {
      await cleanup();
    }
  }
});

test("unbound group bot events enter the inbox by default and respect inboxFilterBots", async () => {
  for (const filterBots of [false, true]) {
    const { store, cleanup } = await seedState(() => undefined);
    try {
      const engine = new BotEventEngine({
        store,
        getSettings: async () =>
          settings({
            inboxFilterBots: filterBots,
            inboxEnabled: true,
            inboxIncludeMentions: false,
            inboxIncludeGroupMessages: true,
          }),
        wake: async () => undefined,
        log: () => undefined,
        now: () => NOW,
        coalesceDelayMs: 0,
      });

      const delivered = await engine.handleEventLine(eventLine());

      assert.equal(delivered, !filterBots);
      assert.deepEqual(
        store.snapshot().inboxItems.map((item) => item.messageId),
        filterBots ? [] : ["om_event"],
      );
    } finally {
      await cleanup();
    }
  }
});
