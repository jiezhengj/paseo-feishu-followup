import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { PaseoApiLike } from "../server/agent-waker.ts";
import { BotEventEngine } from "../server/bot-event-engine.ts";
import {
  bindingPullChatIds,
  bindingShouldTrigger,
  buildBindingWakePrompt,
  InboxEngine,
} from "../server/inbox-engine.ts";
import type { LarkClient, ListChatMessagesInput } from "../server/lark-client.ts";
import { FeishuFollowupService } from "../server/service.ts";
import { FeishuStore } from "../server/store.ts";
import type { GroupBinding, InboxItem, StoredState } from "../shared/types.ts";
import {
  followup,
  larkIdentity,
  message,
  settings,
  stubSpawn,
  tempDir,
} from "./helpers.ts";

const NOW = 20_000_000_000;

function binding(overrides: Partial<GroupBinding> = {}): GroupBinding {
  return {
    id: "binding_1",
    chatId: "oc_group",
    chatName: "项目群",
    targetAgentId: "agent_bound",
    enabled: true,
    triggerOnMention: true,
    triggerOnAllMessages: false,
    replyMode: "draft_only",
    createdAt: NOW - 3_600_000,
    updatedAt: NOW - 3_600_000,
    lastTriggeredAt: null,
    triggerCount: 0,
    ...overrides,
  };
}

function item(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    messageId: "om_plain",
    chatId: "oc_group",
    chatType: "group",
    chatName: "项目群",
    threadId: "",
    senderId: "ou_peer",
    senderName: "同事",
    content: "这个方案下午能定吗",
    createTime: "",
    seenAt: NOW,
    priority: "low",
    status: "new",
    isMention: false,
    appLink: "https://example.com/message/om_plain",
    dispatchedAt: null,
    dispatchedAgentId: "",
    triagedAt: null,
    ...overrides,
  };
}

test("a binding triggers on the traffic it subscribes to", () => {
  const plain = item();
  const mention = item({ messageId: "om_mention", isMention: true, priority: "medium" });
  assert.equal(bindingShouldTrigger(binding({ triggerOnAllMessages: false }), plain), false);
  assert.equal(bindingShouldTrigger(binding({ triggerOnAllMessages: true }), plain), true);
  assert.equal(bindingShouldTrigger(binding(), mention), true);
  assert.equal(bindingShouldTrigger(binding({ triggerOnMention: false }), mention), false);
  assert.equal(bindingShouldTrigger(binding({ enabled: false }), mention), false);
  assert.equal(bindingShouldTrigger(binding({ targetAgentId: " " }), mention), false);
  assert.equal(bindingShouldTrigger(binding({ chatId: "oc_other" }), mention), false);
  const p2p = item({ chatType: "p2p", chatId: "oc_group" });
  assert.equal(bindingShouldTrigger(binding({ triggerOnAllMessages: true }), p2p), false);
});

test("only all-message bindings need a direct pull, and muted groups are skipped", () => {
  const ids = bindingPullChatIds(
    [
      binding({ chatId: "oc_a", triggerOnAllMessages: true }),
      binding({ chatId: "oc_b", triggerOnAllMessages: false }),
      binding({ chatId: "oc_c", triggerOnAllMessages: true, enabled: false }),
      binding({ chatId: "oc_d", triggerOnAllMessages: true }),
    ],
    new Set(["oc_d"]),
  );
  assert.deepEqual(ids, ["oc_a"]);
});

test("the wake prompt carries ids, the link and the reply mode instruction", () => {
  const draft = buildBindingWakePrompt(item(), binding({ replyMode: "draft_only" }));
  assert.match(draft, /oc_group/);
  assert.match(draft, /om_plain/);
  assert.match(draft, /同事/);
  assert.match(draft, /https:\/\/example.com\/message\/om_plain/);
  assert.match(draft, /不要直接向飞书发送/);

  const allowed = buildBindingWakePrompt(item(), binding({ replyMode: "agent_can_reply" }));
  assert.match(allowed, /已授权自动跟进回复/);
  assert.match(allowed, /汇报已发内容/);
  assert.doesNotMatch(allowed, /不要直接向飞书发送/);
});

interface Harness {
  store: FeishuStore;
  engine: InboxEngine;
  wakes: Array<{ agentId: string; text: string }>;
  pulls: ListChatMessagesInput[];
  cleanup(): Promise<void>;
}

async function harness(options: {
  bindings: GroupBinding[];
  plainMessages?: ReturnType<typeof message>[];
  mentionMessages?: ReturnType<typeof message>[];
  overrides?: Partial<Parameters<typeof settings>[0]>;
  muted?: StoredState["mutedChats"];
}): Promise<Harness> {
  const { dir, cleanup } = await tempDir();
  const store = new FeishuStore(join(dir, "state.json"), () => NOW);
  await store.load();
  await store.update((draft) => {
    draft.meta.myOpenId = "ou_me";
    draft.meta.myName = "我";
    draft.groupBindings = options.bindings;
    draft.mutedChats = options.muted ?? [];
  });
  const wakes: Array<{ agentId: string; text: string }> = [];
  const pulls: ListChatMessagesInput[] = [];
  const client = {
    whoami: async () => larkIdentity({ userName: "我", openId: "ou_me" }),
    autoIdentity: async () => larkIdentity({ identity: "bot" }),
    getChatInfo: async () => ({ chatMode: "", name: "", groupMessageType: "" }),
    getMessages: async () => [],
    listThreadMessages: async () => [],
    listChatMessages: async (input: ListChatMessagesInput) => {
      pulls.push(input);
      return options.plainMessages ?? [];
    },
    searchMessages: async (input: { isAtMe?: boolean }) =>
      input.isAtMe ? (options.mentionMessages ?? []) : [],
    getMessagesReadStatus: async () => null,
  } as LarkClient;
  const engine = new InboxEngine({
    store,
    getSettings: async () =>
      settings({
        inboxIncludeP2p: false,
        inboxIncludeMentions: true,
        inboxIncludeGroupMessages: false,
        ...options.overrides,
      }),
    getClient: () => client,
    wake: async (agentId, text) => {
      wakes.push({ agentId, text });
    },
    createAgent: async () => ({ agentId: "created" }),
    log: () => undefined,
    now: () => NOW,
  });
  return { store, engine, wakes, pulls, cleanup };
}

test("InboxEngine no longer polls bound groups (delegated to zero-quota BotEventEngine)", async () => {
  const h = await harness({
    bindings: [binding({ triggerOnAllMessages: true })],
    plainMessages: [message({ messageId: "om_plain", chatId: "oc_group", chatType: "group", mentionedMe: false })],
  });
  try {
    await h.engine.pollOnce();
    assert.equal(h.pulls.length, 0);
    assert.equal(h.store.snapshot().inboxItems.length, 0);
    assert.equal(h.wakes.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("BotEventEngine feeds bound groups in real time with zero API polling", async () => {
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
      coalesceDelayMs: 0,
    });

    const delivered = await botEngine.handleEventLine(
      JSON.stringify({
        message_id: "om_evt_plain",
        chat_id: "oc_group",
        chat_type: "group",
        sender_id: "ou_peer",
        sender_type: "user",
        content: "群里新进展",
        create_time: "1700000000000",
      }),
    );
    assert.equal(delivered, true);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]?.agentId, "agent_bound");
    assert.match(wakes[0]?.text ?? "", /项目群/);

    const items = store.snapshot().inboxItems;
    assert.equal(items.length, 1);
    assert.equal(items[0]?.priority, "low");
    assert.equal(items[0]?.dispatchedAgentId, "agent_bound");

    const saved = store.snapshot().groupBindings[0];
    assert.equal(saved?.triggerCount, 1);
    assert.equal(saved?.lastTriggeredAt, NOW);
  } finally {
    await cleanup();
  }
});

test("BotEventEngine wakes mention-only bindings when myOpenId is mentioned", async () => {
  const { dir, cleanup } = await tempDir();
  const wakes: Array<{ agentId: string; text: string }> = [];
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.groupBindings = [binding({ triggerOnAllMessages: false, triggerOnMention: true })];
    });
    const botEngine = new BotEventEngine({
      store,
      getSettings: async () => settings(),
      wake: async (agentId, text) => {
        wakes.push({ agentId, text });
      },
      log: () => undefined,
      now: () => NOW,
      coalesceDelayMs: 0,
    });

    const skipped = await botEngine.handleEventLine(
      JSON.stringify({
        message_id: "om_evt_no_at",
        chat_id: "oc_group",
        chat_type: "group",
        sender_id: "ou_peer",
        sender_type: "user",
        content: "随便聊聊",
      }),
    );
    assert.equal(skipped, false);
    assert.equal(wakes.length, 0);

    const delivered = await botEngine.handleEventLine(
      JSON.stringify({
        message_id: "om_evt_at_me",
        chat_id: "oc_group",
        chat_type: "group",
        sender_id: "ou_peer",
        sender_type: "user",
        content: "@我 帮忙看下",
        mentions: [{ id: "ou_me", key: "@_user_1", name: "我" }],
      }),
    );
    assert.equal(delivered, true);
    assert.equal(wakes.length, 1);
    const stored = store.snapshot().inboxItems[0];
    assert.equal(stored?.isMention, true);
    assert.equal(stored?.dispatchedAgentId, "agent_bound");
  } finally {
    await cleanup();
  }
});

test("self messages and muted groups never reach a binding", async () => {
  const self = await harness({
    bindings: [binding({ triggerOnAllMessages: true })],
    plainMessages: [
      message({ messageId: "om_self", chatId: "oc_group", chatType: "group", senderId: "ou_me" }),
    ],
  });
  try {
    await self.engine.pollOnce();
    assert.equal(self.store.snapshot().inboxItems.length, 0);
    assert.equal(self.wakes.length, 0);
  } finally {
    await self.cleanup();
  }

  const muted = await harness({
    bindings: [binding({ triggerOnAllMessages: true })],
    plainMessages: [message({ messageId: "om_plain", chatId: "oc_group", chatType: "group" })],
    muted: [{ chatId: "oc_group", chatName: "项目群", mutedAt: NOW, expiresAt: null }],
  });
  try {
    await muted.engine.pollOnce();
    assert.equal(muted.pulls.length, 0);
    assert.equal(muted.wakes.length, 0);
  } finally {
    await muted.cleanup();
  }
});

test("a disabled binding neither pulls nor wakes", async () => {
  const h = await harness({
    bindings: [binding({ triggerOnAllMessages: true, enabled: false })],
    plainMessages: [message({ messageId: "om_plain", chatId: "oc_group", chatType: "group" })],
    mentionMessages: [message({ messageId: "om_mention", chatId: "oc_group", chatType: "group" })],
  });
  try {
    await h.engine.pollOnce();
    assert.equal(h.pulls.length, 0);
    assert.equal(h.wakes.length, 0);
    // The mention still enters the inbox through the normal path, it just does not wake anyone.
    assert.equal(h.store.snapshot().inboxItems.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("follow-ups consumed by other flows keep binding messages out", async () => {
  const h = await harness({
    bindings: [binding({ triggerOnAllMessages: true })],
    plainMessages: [message({ messageId: "om_consumed", chatId: "oc_group", chatType: "group" })],
  });
  try {
    await h.store.update((draft) => {
      draft.followups.push(
        followup({ chatId: "oc_group", threadId: "", baselineMessageIds: ["om_consumed"] }),
      );
    });
    await h.engine.pollOnce();
    assert.equal(h.store.snapshot().inboxItems.length, 0);
    assert.equal(h.wakes.length, 0);
  } finally {
    await h.cleanup();
  }
});

async function serviceFixture(botInChat = true): Promise<{
  service: FeishuFollowupService;
  store: FeishuStore;
  cleanup(): Promise<void>;
}> {
  const { dir, cleanup } = await tempDir();
  const service = new FeishuFollowupService({
    stateFile: join(dir, "state.json"),
    spawnFn: stubSpawn(),
    getSettings: async () => settings(),
    getPaseo: () =>
      ({
        agents: { ref: () => ({ send: async () => ({}) }) },
      }) as unknown as PaseoApiLike,
    createClient: () =>
      ({
        checkBotInChat: async (chatId: string) =>
          botInChat
            ? { inChat: true, chatName: chatId === "oc_group" ? "项目群" : "", reason: "" }
            : { inChat: false, chatName: "", reason: "bot not in chat" },
      }) as unknown as LarkClient,
    log: () => undefined,
    now: () => NOW,
  });
  await service.load();
  return { service, store: service.store, cleanup };
}

test("upsert rejects group binding when the app bot is not in the group", async () => {
  const { service, cleanup } = await serviceFixture(false);
  try {
    const rejected = await service.upsertGroupBinding({
      chatId: "oc_group",
      chatName: "项目群",
      targetAgentId: "agent_a",
    });
    assert.equal(rejected.ok, false);
    assert.match(rejected.message, /机器人/);
    assert.equal(rejected.state.groupBindings.length, 0);
  } finally {
    service.stop();
    await cleanup();
  }
});

test("upsert creates then updates, remove deletes", async () => {
  const { service, store, cleanup } = await serviceFixture();
  try {
    const created = await service.upsertGroupBinding({
      chatId: "oc_group",
      chatName: "项目群",
      targetAgentId: "agent_a",
      triggerOnAllMessages: true,
    });
    assert.equal(created.ok, true);
    assert.equal(created.state.groupBindings.length, 1);
    assert.equal(created.state.groupBindings[0]?.triggerCount, 0);

    await store.update((draft) => {
      draft.groupBindings[0]!.lastTriggeredAt = NOW;
      draft.groupBindings[0]!.triggerCount = 4;
    });

    const updated = await service.upsertGroupBinding({
      chatId: "oc_group",
      targetAgentId: "agent_b",
      replyMode: "agent_can_reply",
      triggerOnMention: false,
    });
    const saved = updated.state.groupBindings[0];
    assert.equal(updated.state.groupBindings.length, 1);
    assert.equal(saved?.id, created.state.groupBindings[0]?.id);
    assert.equal(saved?.targetAgentId, "agent_b");
    assert.equal(saved?.triggerCount, 4);
    assert.equal(saved?.replyMode, "agent_can_reply");
    assert.equal(saved?.triggerOnMention, false);
    assert.equal(saved?.triggerOnAllMessages, true);

    const removed = await service.removeGroupBinding({ chatId: "oc_group" });
    assert.equal(removed.ok, true);
    assert.equal(removed.state.groupBindings.length, 0);

    const missing = await service.removeGroupBinding({ chatId: "oc_group" });
    assert.equal(missing.ok, false);
  } finally {
    service.stop();
    await cleanup();
  }
});

test("service state exposes bindings for the client", async () => {
  const { service, cleanup } = await serviceFixture();
  try {
    await service.upsertGroupBinding({ chatId: "oc_group", targetAgentId: "agent_a" });
    const state = await service.state();
    assert.equal(state.groupBindings.length, 1);
    assert.equal(state.groupBindings[0]?.targetAgentId, "agent_a");
  } finally {
    service.stop();
    await cleanup();
  }
});

export type { StoredState };
