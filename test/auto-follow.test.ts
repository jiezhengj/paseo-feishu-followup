import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { PaseoApiLike } from "../server/agent-waker.ts";
import { selectNewReplies } from "../server/followup-engine.ts";
import type { LarkClient } from "../server/lark-client.ts";
import { FeishuFollowupService, decideAutoFollow } from "../server/service.ts";
import type { FeishuSettingsValues } from "../shared/settings.ts";
import { followup, message, settings, tempDir } from "./helpers.ts";

const NOW = Date.UTC(2026, 0, 5, 3, 0, 0);

function noopPaseo(): PaseoApiLike {
  return {
    agents: {
      ref: () => ({
        send: async () => ({}),
      }),
    },
    providers: { listAvailable: async () => ({ providers: [] }) },
    workspaces: {
      ref: () => ({ agents: { create: async () => ({ id: "agent-new" }) } }),
    },
  } as unknown as PaseoApiLike;
}

interface ChatOptions {
  chatMode?: string;
  name?: string;
  groupMessageType?: string;
  messages?: ReturnType<typeof message>[];
  chatInfoThrows?: boolean;
}

function fakeClient(options: ChatOptions = {}): LarkClient {
  const messages = options.messages ?? [message({ messageId: "om_seed", threadId: "" })];
  return {
    whoami: async () => ({
      profile: "",
      appId: "",
      brand: "feishu",
      identity: "user",
      tokenStatus: "ready",
      userName: "我",
      openId: "ou_me",
    }),
    getChatInfo: async () => {
      if (options.chatInfoThrows) throw new Error("boom");
      return {
        chatMode: options.chatMode ?? "",
        name: options.name ?? "",
        groupMessageType: options.groupMessageType ?? "",
      };
    },
    getMessages: async () => [],
    listChatMessages: async () => [...messages],
    listThreadMessages: async () => [...messages],
    searchMessages: async () => [],
    getMessagesReadStatus: async () => null,
  };
}

async function buildService(
  client: LarkClient,
): Promise<{ service: FeishuFollowupService; cleanup(): Promise<void> }> {
  const { dir, cleanup } = await tempDir();
  const service = new FeishuFollowupService({
    stateFile: join(dir, "state.json"),
    getSettings: async () => settings(),
    getPaseo: () => noopPaseo(),
    createClient: () => client,
    log: () => undefined,
    now: () => NOW,
  });
  await service.load();
  await service.store.update((draft) => {
    draft.meta.myOpenId = "ou_me";
  });
  return { service, cleanup };
}

function autoInput(overrides: Partial<Parameters<FeishuFollowupService["autoWatch"]>[0]> = {}) {
  return {
    chatId: "oc_chat",
    targetAgentId: "agent_sender",
    targetWorkspaceId: "ws_1",
    autoFollowGroupChat: false,
    settings: settings() as FeishuSettingsValues,
    ...overrides,
  };
}

test("private chats follow the whole conversation", () => {
  const decision = decideAutoFollow({
    chatMode: "p2p",
    groupMessageType: "",
    hasChatId: true,
    autoFollowGroupChat: false,
  });
  assert.equal(decision.scope, "chat");
  assert.equal(decision.threadId, "");
});

test("topic groups follow the topic of the sent root message", () => {
  const withRoot = decideAutoFollow({
    chatMode: "group",
    groupMessageType: "thread",
    sentMessageId: "om_root",
    hasChatId: true,
    autoFollowGroupChat: false,
  });
  assert.equal(withRoot.scope, "thread");
  assert.equal(withRoot.threadId, "om_root");

  const withThread = decideAutoFollow({
    chatMode: "group",
    groupMessageType: "thread",
    threadId: "omt_topic",
    sentMessageId: "om_root",
    hasChatId: true,
    autoFollowGroupChat: false,
  });
  assert.equal(withThread.threadId, "omt_topic");

  const noHandle = decideAutoFollow({
    chatMode: "group",
    groupMessageType: "thread",
    hasChatId: true,
    autoFollowGroupChat: true,
  });
  assert.equal(noHandle.scope, null);
  assert.match(noHandle.reason, /话题句柄/);
});

test("plain groups follow only with the group switch on", () => {
  const off = decideAutoFollow({
    chatMode: "group",
    groupMessageType: "",
    hasChatId: true,
    autoFollowGroupChat: false,
  });
  assert.equal(off.scope, null);

  const on = decideAutoFollow({
    chatMode: "group",
    groupMessageType: "",
    hasChatId: true,
    autoFollowGroupChat: true,
  });
  assert.equal(on.scope, "chat");

  const inTopic = decideAutoFollow({
    chatMode: "group",
    groupMessageType: "",
    threadId: "omt_reply",
    hasChatId: true,
    autoFollowGroupChat: false,
  });
  assert.equal(inTopic.scope, "thread");
  assert.equal(inTopic.threadId, "omt_reply");
});

test("autoWatch keeps one active follow-up per chat and thread", async () => {
  const { service, cleanup } = await buildService(fakeClient({ chatMode: "p2p" }));
  try {
    const first = await service.autoWatch(autoInput());
    assert.equal(first.created, true);
    const second = await service.autoWatch(autoInput());
    assert.equal(second.created, false);
    assert.equal(second.reason, "已有活跃跟进");
    assert.equal(service.store.snapshot().followups.length, 1);
    assert.equal(service.store.snapshot().followups[0]?.targetSource, "auto-send");
    assert.equal(service.store.snapshot().followups[0]?.targetAgentId, "agent_sender");
  } finally {
    await cleanup();
  }
});

test("autoWatch rebuilds once the previous follow-up is closed", async () => {
  const { service, cleanup } = await buildService(fakeClient({ chatMode: "p2p" }));
  try {
    const first = await service.autoWatch(autoInput());
    assert.ok(first.id);
    await service.closeFollowup(first.id ?? "");
    const again = await service.autoWatch(autoInput());
    assert.equal(again.created, true);
    assert.equal(service.store.snapshot().followups.length, 1);
    assert.equal(service.store.snapshot().followups[0]?.status, "active");
  } finally {
    await cleanup();
  }
});

test("autoWatch does not treat another thread as a duplicate", async () => {
  const { service, cleanup } = await buildService(
    fakeClient({ chatMode: "group", groupMessageType: "thread" }),
  );
  try {
    const first = await service.autoWatch(autoInput({ sentMessageId: "om_root_a" }));
    assert.equal(first.created, true);
    const second = await service.autoWatch(autoInput({ sentMessageId: "om_root_b" }));
    assert.equal(second.created, true);
    assert.equal(service.store.snapshot().followups.length, 2);
  } finally {
    await cleanup();
  }
});

test("autoWatch labels a private follow-up after the other person", async () => {
  const { service, cleanup } = await buildService(
    fakeClient({
      chatMode: "p2p",
      messages: [
        message({ messageId: "om_peer", senderId: "ou_peer", senderName: "小王", threadId: "" }),
        message({ messageId: "om_me", senderId: "ou_me", senderName: "我", threadId: "" }),
      ],
    }),
  );
  try {
    const result = await service.autoWatch(autoInput());
    assert.equal(result.created, true);
    const created = service.store.snapshot().followups[0];
    assert.equal(created?.label, "小王");
    assert.equal(created?.chatType, "p2p");
  } finally {
    await cleanup();
  }
});

test("autoWatch degrades to chat rules when the chat lookup fails", async () => {
  const { service, cleanup } = await buildService(
    fakeClient({ chatMode: "p2p", chatInfoThrows: true }),
  );
  try {
    const result = await service.autoWatch(autoInput());
    assert.equal(result.created, false);
    assert.equal(service.store.snapshot().followups.length, 0);
  } finally {
    await cleanup();
  }
});

test("autoWatch skips a direct chat whose counterpart is only a bot", async () => {
  const { service, cleanup } = await buildService(
    fakeClient({
      chatMode: "p2p",
      messages: [
        message({ messageId: "om_bot", senderId: "ou_app", senderName: "智能助手", threadId: "", isBot: true }),
      ],
    }),
  );
  try {
    const result = await service.autoWatch(autoInput());
    assert.equal(result.created, false);
    assert.equal(result.reason, "私聊对方是机器人，不建立跟进");
    assert.equal(service.store.snapshot().followups.length, 0);
  } finally {
    await cleanup();
  }
});

test("bot replies never wake a follow-up", () => {
  const seen = selectNewReplies(
    [
      message({ messageId: "om_human", senderId: "ou_human", isBot: false }),
      message({ messageId: "om_bot", senderId: "ou_bot", isBot: true }),
    ],
    followup({ baselineMessageIds: [], threadId: "omt_thread" }),
    "ou_me",
  );

  assert.deepEqual(
    seen.map((entry) => entry.messageId),
    ["om_human"],
  );
});
