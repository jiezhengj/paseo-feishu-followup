import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { PaseoApiLike } from "../server/agent-waker.ts";
import { FEISHU_SYSTEM_PROMPT, buildFollowupTools } from "../server/agent-tools.ts";
import { selectNewReplies } from "../server/followup-engine.ts";
import type { LarkClient } from "../server/lark-client.ts";
import { FeishuFollowupService, decideAutoFollow } from "../server/service.ts";
import type { FeishuSettingsValues } from "../shared/settings.ts";
import {
  followup,
  larkIdentity,
  message,
  settings,
  stubSpawn,
  tempDir,
} from "./helpers.ts";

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
    whoami: async () => larkIdentity({ userName: "我", openId: "ou_me" }),
    autoIdentity: async () => larkIdentity({ identity: "bot" }),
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
    spawnFn: stubSpawn(),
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
    // The closed record stays in the history; the new one is appended after it.
    const followups = service.store.snapshot().followups;
    assert.equal(followups.length, 2);
    assert.equal(followups[0]?.id, first.id);
    assert.equal(followups[0]?.status, "closed");
    assert.equal(followups[1]?.status, "active");
  } finally {
    await cleanup();
  }
});

test("autoWatch hands the follow-up over to a different session", async () => {
  const logs: string[] = [];
  const { dir, cleanup } = await tempDir();
  const service = new FeishuFollowupService({
    stateFile: join(dir, "state.json"),
    spawnFn: stubSpawn(),
    getSettings: async () => settings(),
    getPaseo: () => noopPaseo(),
    createClient: () => fakeClient({ chatMode: "p2p" }),
    log: (message) => logs.push(message),
    now: () => NOW,
  });
  await service.load();
  await service.store.update((draft) => {
    draft.meta.myOpenId = "ou_me";
  });
  try {
    const first = await service.autoWatch(autoInput({ targetAgentId: "agent_a" }));
    assert.equal(first.created, true);

    const second = await service.autoWatch(autoInput({ targetAgentId: "agent_b" }));
    assert.equal(second.created, true);
    assert.equal(second.reason, "已从其他会话接管跟进");
    assert.notEqual(second.id, first.id);

    const followups = service.store.snapshot().followups;
    assert.equal(followups.length, 2);
    assert.equal(followups[0]?.targetAgentId, "agent_a");
    assert.equal(followups[0]?.status, "closed");
    assert.equal(followups[0]?.closedAt, NOW);
    assert.equal(followups[1]?.targetAgentId, "agent_b");
    assert.equal(followups[1]?.status, "active");
    assert.ok(logs.some((line) => line.includes(`接管控件：oc_chat 从 agent_a 转到 agent_b`)));

    // The new owner is the one that keeps it from here on.
    const third = await service.autoWatch(autoInput({ targetAgentId: "agent_b" }));
    assert.equal(third.created, false);
    assert.equal(third.reason, "已有活跃跟进");
    assert.equal(third.id, second.id);
    assert.equal(service.store.snapshot().followups.length, 2);
  } finally {
    await cleanup();
  }
});

test("a hand-over inherits what the previous owner already knew", async () => {
  const client = fakeClient({
    chatMode: "p2p",
    messages: [
      message({ messageId: "om_seed", threadId: "" }),
      message({ messageId: "om_unread_reply", threadId: "" }),
    ],
  });
  const { service, cleanup } = await buildService(client);
  try {
    const first = await service.autoWatch(autoInput({ targetAgentId: "agent_a" }));
    // The first owner delivered one reply before the hand-over.
    await service.store.update((draft) => {
      const record = draft.followups.find((item) => item.id === first.id);
      if (!record) return;
      record.baselineMessageIds = ["om_seed"];
      record.seenMessageIds = ["om_seed", "om_known_reply"];
    });

    const second = await service.autoWatch(autoInput({ targetAgentId: "agent_b" }));
    assert.equal(second.created, true);
    const taken = service.store.snapshot().followups.find((item) => item.id === second.id);
    assert.deepEqual(taken?.baselineMessageIds.sort(), ["om_known_reply", "om_seed"].sort());
    // The reply nobody had consumed yet is not swallowed: it is not accounted.
    assert.equal(taken?.baselineMessageIds.includes("om_unread_reply"), false);
  } finally {
    await cleanup();
  }
});

test("a cold record is not inherited, so old history is not replayed", async () => {
  const { service, cleanup } = await buildService(
    fakeClient({
      chatMode: "p2p",
      messages: [message({ messageId: "om_seed", threadId: "" }), message({ messageId: "om_fresh", threadId: "" })],
    }),
  );
  try {
    const first = await service.autoWatch(autoInput({ targetAgentId: "agent_a" }));
    await service.store.update((draft) => {
      const record = draft.followups.find((item) => item.id === first.id);
      if (!record) return;
      record.baselineMessageIds = ["om_ancient"];
      record.updatedAt = NOW - 3 * 24 * 60 * 60 * 1000;
    });

    const second = await service.autoWatch(autoInput({ targetAgentId: "agent_b" }));
    const taken = service.store.snapshot().followups.find((item) => item.id === second.id);
    assert.deepEqual(taken?.baselineMessageIds.sort(), ["om_fresh", "om_seed"].sort());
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

test("autoWatch allows a bot-only direct chat by default and names it after the bot", async () => {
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
    assert.equal(result.created, true);
    const saved = service.store.snapshot().followups[0];
    assert.equal(saved?.chatName, "智能助手");
    assert.equal(saved?.label, "智能助手");
  } finally {
    await cleanup();
  }
});

test("autoWatch skips a bot-only direct chat when followupFilterBots is on", async () => {
  const { service, cleanup } = await buildService(
    fakeClient({
      chatMode: "p2p",
      messages: [
        message({ messageId: "om_bot", senderId: "ou_app", senderName: "智能助手", threadId: "", isBot: true }),
      ],
    }),
  );
  try {
    const result = await service.autoWatch(
      autoInput({ settings: settings({ followupFilterBots: true }) }),
    );
    assert.equal(result.created, false);
    assert.equal(result.reason, "私聊对方是机器人，不建立跟进");
    assert.equal(service.store.snapshot().followups.length, 0);
  } finally {
    await cleanup();
  }
});

test("bot replies reach a follow-up by default and can be filtered by switch", () => {
  const messages = [
    message({ messageId: "om_human", senderId: "ou_human", isBot: false }),
    message({ messageId: "om_bot", senderId: "ou_bot", isBot: true }),
  ];
  const item = followup({ baselineMessageIds: [], threadId: "omt_thread" });
  assert.deepEqual(
    selectNewReplies(messages, item, "ou_me").map((entry) => entry.messageId),
    ["om_human", "om_bot"],
  );
  assert.deepEqual(
    selectNewReplies(messages, item, "ou_me", new Set(), true).map((entry) => entry.messageId),
    ["om_human"],
  );
});

test("closing the owning session releases its follow-ups", async () => {
  const { service, cleanup } = await buildService(fakeClient({ chatMode: "p2p" }));
  try {
    const mine = await service.autoWatch(autoInput({ targetAgentId: "agent_a" }));
    await service.store.update((draft) => {
      const record = draft.followups.find((item) => item.id === mine.id);
      if (record) record.chatId = "oc_other";
    });
    const other = await service.autoWatch(autoInput({ targetAgentId: "agent_b", chatId: "oc_chat" }));
    assert.equal(other.created, true);

    assert.equal(await service.releaseFollowupsOfAgent("agent_b"), 1);
    const released = service.store.snapshot().followups.find((item) => item.id === other.id);
    assert.equal(released?.status, "closed");
    assert.equal(released?.closedAt, NOW);
    // Another session's record is untouched.
    assert.equal(service.store.snapshot().followups.find((item) => item.id === mine.id)?.status, "active");
    // Releasing twice is harmless.
    assert.equal(await service.releaseFollowupsOfAgent("agent_b"), 0);
  } finally {
    await cleanup();
  }
});

test("autoWatch rule A keeps a group bound to the sending subagent on that subagent", async () => {
  const { service, cleanup } = await buildService(fakeClient({ chatMode: "group" }));
  try {
    await service.store.update((draft) => {
      draft.groupBindings.push({
        id: "binding_sub",
        chatId: "oc_chat",
        chatName: "子 Agent 群",
        targetAgentId: "agent_sub",
        enabled: true,
        triggerOnMention: true,
        triggerOnAllMessages: false,
        replyMode: "draft_only",
        createdAt: NOW - 1000,
        updatedAt: NOW - 1000,
        lastTriggeredAt: null,
        triggerCount: 0,
      });
    });
    const result = await service.autoWatch(
      autoInput({
        chatId: "oc_chat",
        targetAgentId: "agent_parent",
        senderAgentId: "agent_sub",
        autoFollowGroupChat: true,
      }),
    );
    assert.equal(result.created, true);
    const created = service.store.snapshot().followups.find((item) => item.id === result.id);
    assert.equal(created?.targetAgentId, "agent_sub");
    assert.equal(created?.targetSource, "auto-send");
  } finally {
    await cleanup();
  }
});

test("autoWatch rule B never takes an active follow-up away from the sending subagent", async () => {
  const { service, cleanup } = await buildService(fakeClient({ chatMode: "p2p" }));
  try {
    await service.store.update((draft) => {
      draft.followups.push(
        followup({
          id: "f_sub_owned",
          chatId: "oc_chat",
          threadId: "",
          status: "active",
          targetAgentId: "agent_sub",
          targetSource: "explicit",
        }),
      );
    });
    const result = await service.autoWatch(
      autoInput({ targetAgentId: "agent_parent", senderAgentId: "agent_sub" }),
    );
    assert.equal(result.created, false);
    assert.equal(result.reason, "已有活跃跟进");
    assert.equal(result.id, "f_sub_owned");
    const followups = service.store.snapshot().followups;
    assert.equal(followups.length, 1);
    assert.equal(followups[0]?.status, "active");
    assert.equal(followups[0]?.targetAgentId, "agent_sub");
  } finally {
    await cleanup();
  }
});

test("autoWatch rule C does not preempt an explicitly assigned owner", async () => {
  const logs: string[] = [];
  const { dir, cleanup } = await tempDir();
  try {
    const service = new FeishuFollowupService({
      stateFile: join(dir, "state.json"),
      spawnFn: stubSpawn(),
      getSettings: async () => settings(),
      getPaseo: () => noopPaseo(),
      createClient: () => fakeClient({ chatMode: "p2p" }),
      log: (message) => logs.push(message),
      now: () => NOW,
    });
    await service.load();
    await service.store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.followups.push(
        followup({
          id: "f_explicit_owner",
          chatId: "oc_chat",
          threadId: "",
          status: "active",
          targetAgentId: "agent_owner",
          targetSource: "caller",
        }),
      );
    });
    const result = await service.autoWatch(
      autoInput({ targetAgentId: "agent_other", senderAgentId: "agent_sender" }),
    );
    assert.equal(result.created, false);
    assert.equal(result.reason, "已有显式跟进，自动跟进不抢占归属");
    assert.equal(result.id, "f_explicit_owner");
    const followups = service.store.snapshot().followups;
    assert.equal(followups.length, 1);
    assert.equal(followups[0]?.status, "active");
    assert.equal(followups[0]?.targetAgentId, "agent_owner");
    assert.ok(logs.some((line) => line.includes("不抢占显式跟进")));
  } finally {
    await cleanup();
  }
});

test("autoWatch rule D still allows takeover of a previous automatic fallback", async () => {
  const { service, cleanup } = await buildService(fakeClient({ chatMode: "p2p" }));
  try {
    await service.store.update((draft) => {
      draft.followups.push(
        followup({
          id: "f_auto_old",
          chatId: "oc_chat",
          threadId: "",
          status: "active",
          targetAgentId: "agent_a",
          targetSource: "auto-send",
        }),
      );
    });
    const result = await service.autoWatch(
      autoInput({ targetAgentId: "agent_b", senderAgentId: "agent_b" }),
    );
    assert.equal(result.created, true);
    assert.equal(result.reason, "已从其他会话接管跟进");
    const followups = service.store.snapshot().followups;
    assert.equal(followups.find((item) => item.id === "f_auto_old")?.status, "closed");
    assert.equal(
      followups.find((item) => item.id === result.id)?.targetAgentId,
      "agent_b",
    );
  } finally {
    await cleanup();
  }
});

test("prompt and list output expose dedicated watch ownership and target source", async () => {
  assert.match(FEISHU_SYSTEM_PROMPT, /feishu\.watch-owner/);
  assert.match(FEISHU_SYSTEM_PROMPT, /wakeParent: false/);
  assert.match(FEISHU_SYSTEM_PROMPT, /监听权会锁定在子 Agent 自己身上/);

  const fakeService = {
    listFollowups: async () => [
      followup({
        id: "f_owner",
        label: "客户群",
        chatName: "客户群",
        targetAgentId: "agent_owner",
        targetSource: "caller",
      }),
    ],
  } as unknown as FeishuFollowupService;
  const tools = buildFollowupTools({
    service: fakeService,
    callerAgentId: "agent_caller",
    labels: null,
    parentAgentId: null,
  });
  const listTool = tools.find((tool) => tool.name === "list_feishu_followups");
  assert.ok(listTool);
  const result = await listTool.execute({}, {} as never);
  assert.match(result.text ?? "", /归属 agent_owner（caller）/);
  const structured = result.structuredContent as {
    followups: Array<{ targetAgentId: string; targetSource: string }>;
  };
  assert.equal(structured.followups[0]?.targetAgentId, "agent_owner");
  assert.equal(structured.followups[0]?.targetSource, "caller");
});
