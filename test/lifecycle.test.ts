import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { PaseoApiLike } from "../server/agent-waker.ts";
import { FollowupEngine } from "../server/followup-engine.ts";
import { InboxEngine } from "../server/inbox-engine.ts";
import type { LarkClient } from "../server/lark-client.ts";
import { FeishuFollowupService } from "../server/service.ts";
import { FeishuStore } from "../server/store.ts";
import type { InboxItem, StoredState } from "../shared/types.ts";
import {
  followup,
  larkIdentity,
  message,
  settings,
  stubSpawn,
  tempDir,
} from "./helpers.ts";

const NOW = 20_000_000_000;
const HOUR = 3_600_000;

function inboxItem(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    messageId: "om_1",
    chatId: "oc_1",
    chatType: "p2p",
    chatName: "直接消息",
    threadId: "",
    senderId: "ou_peer",
    senderName: "对方",
    content: "帮我看一下这个需求",
    createTime: "",
    seenAt: NOW - 60_000,
    priority: "high",
    status: "new",
    isMention: false,
    appLink: "",
    dispatchedAt: null,
    dispatchedAgentId: "",
    triagedAt: null,
    ...overrides,
  };
}

async function serviceFixture(
  history: Record<string, string[]> = {},
  failHistory = false,
): Promise<{
  service: FeishuFollowupService;
  store: FeishuStore;
  wakes: Array<{ agentId: string; text: string }>;
  cleanup(): Promise<void>;
}> {
  const { dir, cleanup } = await tempDir();
  const wakes: Array<{ agentId: string; text: string }> = [];
  const service = new FeishuFollowupService({
    stateFile: join(dir, "state.json"),
    spawnFn: stubSpawn(),
    getSettings: async () => settings(),
    getPaseo: () =>
      ({
        agents: {
          ref: (agentId: string) => ({
            send: async (text: string) => {
              wakes.push({ agentId, text });
              return {};
            },
          }),
        },
      }) as unknown as PaseoApiLike,
    log: () => undefined,
    now: () => NOW,
    createClient: historyClient(history, failHistory),
  });
  await service.load();
  return { service, store: service.store, wakes, cleanup };
}

/** Fake lark client: returns the newest-first history configured for a chat or topic. */
function historyClient(
  history: Record<string, string[]>,
  fail = false,
): (() => LarkClient) | undefined {
  return () =>
    ({
      listChatMessages: async ({ chatId }: { chatId: string }) => {
        if (fail) throw new Error("lark-cli failed");
        return (history[chatId] ?? []).map((messageId) => ({ messageId, threadId: "", chatId }));
      },
      listThreadMessages: async ({ threadId }: { threadId: string }) => {
        if (fail) throw new Error("lark-cli failed");
        return (history[threadId] ?? []).map((messageId) => ({ messageId, threadId }));
      },
    }) as unknown as LarkClient;
}

test("dispatch with alsoFollowup creates one follow-up for the target", async () => {
  const { service, store, cleanup } = await serviceFixture({
    oc_1: ["om_newer", "om_a", "om_older"],
    omt_1: ["om_b"],
  });
  try {
    await store.update((draft) => {
      draft.inboxItems.push(
        inboxItem({ messageId: "om_a" }),
        inboxItem({ messageId: "om_b", chatType: "group", threadId: "omt_1", chatName: "项目群" }),
      );
    });
    const result = await service.dispatchToAgent(["om_a", "om_b"], "agent-new", true);
    assert.equal(result.ok, true);
    const followups = store.snapshot().followups;
    assert.equal(followups.length, 2);
    assert.ok(followups.every((item) => item.status === "active" && item.targetAgentId === "agent-new"));
    const p2p = followups.find((item) => item.chatId === "oc_1");
    const group = followups.find((item) => item.chatType === "group");
    // The older history is already seen, otherwise the first poll would dump it all.
    assert.deepEqual(p2p?.baselineMessageIds, ["om_a", "om_older"]);
    assert.equal(p2p?.threadId, "");
    assert.equal(group?.threadId, "omt_1");
    assert.match(result.message, /建立 2 条后续跟进/);
  } finally {
    service.stop();
    await cleanup();
  }
});

test("dispatch still creates the follow-up when the history cannot be read", async () => {
  const { service, store, cleanup } = await serviceFixture({}, true);
  try {
    await store.update((draft) => {
      draft.inboxItems.push(inboxItem({ messageId: "om_a" }));
    });
    const result = await service.dispatchToAgent(["om_a"], "agent-new", true);
    assert.equal(result.ok, true);
    const [followup] = store.snapshot().followups;
    assert.deepEqual(followup?.baselineMessageIds, ["om_a"]);
    assert.equal(followup?.status, "active");
  } finally {
    service.stop();
    await cleanup();
  }
});

test("an unknown anchor falls back to the dispatched ids", async () => {
  const { service, store, cleanup } = await serviceFixture({ oc_1: ["om_x", "om_y"] });
  try {
    await store.update((draft) => {
      draft.inboxItems.push(inboxItem({ messageId: "om_a" }));
    });
    await service.dispatchToAgent(["om_a"], "agent-new", true);
    const [followup] = store.snapshot().followups;
    // The page never showed the dispatched message, so its position is unknown: stay conservative.
    assert.deepEqual(followup?.baselineMessageIds, ["om_a"]);
  } finally {
    service.stop();
    await cleanup();
  }
});

test("dispatch without alsoFollowup keeps the old behaviour", async () => {
  const { service, store, cleanup } = await serviceFixture();
  try {
    await store.update((draft) => {
      draft.inboxItems.push(inboxItem());
    });
    await service.dispatchToAgent(["om_1"], "agent-new");
    assert.equal(store.snapshot().followups.length, 0);
  } finally {
    service.stop();
    await cleanup();
  }
});

test("a different target hands over and keeps the old record in history", async () => {
  const { service, store, cleanup } = await serviceFixture();
  try {
    await store.update((draft) => {
      draft.followups.push(followup({ id: "old", chatId: "oc_1", threadId: "", targetAgentId: "agent-old" }));
      draft.inboxItems.push(inboxItem());
    });
    await service.dispatchToAgent(["om_1"], "agent-new", true);
    const followups = store.snapshot().followups;
    assert.equal(followups.length, 2);
    const old = followups.find((item) => item.id === "old");
    assert.equal(old?.status, "closed");
    assert.equal(old?.closedAt, NOW);
    const active = followups.filter((item) => item.status === "active");
    assert.equal(active.length, 1);
    assert.equal(active[0]?.targetAgentId, "agent-new");
  } finally {
    service.stop();
    await cleanup();
  }
});

test("the same target refreshes the label instead of duplicating", async () => {
  const { service, store, cleanup } = await serviceFixture();
  try {
    await store.update((draft) => {
      draft.followups.push(
        followup({ id: "same", chatId: "oc_1", threadId: "", targetAgentId: "agent-a", label: "旧名字" }),
      );
      draft.inboxItems.push(inboxItem({ chatName: "新名字" }));
    });
    await service.dispatchToAgent(["om_1"], "agent-a", true);
    const followups = store.snapshot().followups;
    assert.equal(followups.length, 1);
    assert.equal(followups[0]?.label, "新名字");
    assert.equal(followups[0]?.status, "active");
  } finally {
    service.stop();
    await cleanup();
  }
});

test("reopen resets counters and keeps reported replies as baseline", async () => {
  const { service, store, cleanup } = await serviceFixture();
  try {
    await store.update((draft) => {
      draft.followups.push(
        followup({
          id: "closed",
          status: "closed",
          closedAt: NOW - HOUR,
          replyCount: 7,
          timeoutNotifiedAt: NOW - HOUR,
          seenMessageIds: ["om_seen"],
          baselineMessageIds: ["om_baseline"],
        }),
      );
    });
    const result = await service.reopenFollowup("closed");
    assert.equal(result.ok, true);
    const reopened = store.snapshot().followups[0];
    assert.equal(reopened?.status, "active");
    assert.equal(reopened?.replyCount, 0);
    assert.equal(reopened?.timeoutNotifiedAt, null);
    assert.equal(reopened?.closedAt, null);
    assert.deepEqual(reopened?.baselineMessageIds, ["om_baseline", "om_seen"]);
    assert.deepEqual(reopened?.seenMessageIds, []);
  } finally {
    service.stop();
    await cleanup();
  }
});

test("closing a follow-up never mutes the conversation", async () => {
  const { service, store, cleanup } = await serviceFixture();
  try {
    await store.update((draft) => {
      draft.followups.push(followup({ id: "f1" }));
    });
    await service.closeFollowup("f1");
    const state = await service.state();
    assert.equal(state.mutedChats.length, 0);
  } finally {
    service.stop();
    await cleanup();
  }
});

test("mute for 24 hours expires on its own, permanent mute does not", async () => {
  let now = NOW;
  const { dir, cleanup } = await tempDir();
  try {
    const service = new FeishuFollowupService({
      stateFile: join(dir, "state.json"),
      spawnFn: stubSpawn(),
      getSettings: async () => settings(),
      getPaseo: () => null,
      log: () => undefined,
      now: () => now,
    });
    await service.load();
    await service.muteChat("oc_1", "直接消息", 24);
    let state = await service.state();
    assert.equal(state.mutedChats.length, 1);
    assert.equal(state.mutedChats[0]?.expiresAt, NOW + 24 * HOUR);

    now = NOW + 25 * HOUR;
    state = await service.state();
    assert.equal(state.mutedChats.length, 0);
    assert.equal(service.store.snapshot().mutedChats.length, 0);

    await service.muteChat("oc_2", "另一个群", null);
    now = NOW + 10_000 * HOUR;
    state = await service.state();
    assert.equal(state.mutedChats.length, 1);
    assert.equal(state.mutedChats[0]?.expiresAt, null);

    const unmuted = await service.unmuteChat("oc_2");
    assert.equal(unmuted.ok, true);
    assert.equal((await service.state()).mutedChats.length, 0);
    service.stop();
  } finally {
    await cleanup();
  }
});

function inboxClient(messages: ReturnType<typeof message>[]): LarkClient {
  return {
    whoami: async () => larkIdentity({ userName: "我", openId: "ou_me" }),
    autoIdentity: async () => larkIdentity({ identity: "bot" }),
    getChatInfo: async () => ({ chatMode: "", name: "", groupMessageType: "" }),
    getMessages: async () => [],
    listChatMessages: async () => [],
      listThreadMessages: async () => [],
    searchMessages: async (input) =>
      input.chatType === "p2p" ? messages.map((item) => ({ ...item })) : [],
    getMessagesReadStatus: async () => null,
  };
}

test("the inbox skips muted conversations until the mute expires", async () => {
  let now = NOW;
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => now);
    await store.load();
    const engine = new InboxEngine({
      store,
      getSettings: async () => settings({ inboxIncludeMentions: false }),
      getClient: () =>
        inboxClient([
          message({ messageId: "om_p2p", chatId: "oc_1", chatType: "p2p", chatName: "私聊" }),
        ]),
      wake: async () => undefined,
      createAgent: async () => ({ agentId: "" }),
      log: () => undefined,
      now: () => now,
    });

    await engine.pollOnce();
    assert.equal(store.snapshot().inboxItems.length, 1);

    await store.update((draft) => {
      draft.inboxItems = [];
      draft.mutedChats = [{ chatId: "oc_1", chatName: "私聊", mutedAt: now, expiresAt: now + HOUR }];
    });
    await engine.pollOnce();
    assert.equal(store.snapshot().inboxItems.length, 0);

    now = NOW + 2 * HOUR;
    await engine.pollOnce();
    assert.equal(store.snapshot().inboxItems.length, 1);
    assert.equal(store.snapshot().mutedChats.length, 0);
  } finally {
    await cleanup();
  }
});

function lifecycleEngine(options: {
  followups: ReturnType<typeof followup>[];
  overrides?: Partial<Parameters<typeof settings>[0]>;
  now?: number;
}): {
  store: FeishuStore;
  engine: FollowupEngine;
  wakes: Array<{ agentId: string; text: string }>;
  cleanup(): Promise<void>;
} {
  const wakes: Array<{ agentId: string; text: string }> = [];
  const storePromise = tempDir();
  const holder: { cleanup(): Promise<void> } = { cleanup: async () => undefined };
  let store: FeishuStore | null = null;
  const engine = new FollowupEngine({
    store: {
      load: async () => {
        if (!store) {
          const { dir, cleanup } = await storePromise;
          holder.cleanup = cleanup;
          store = new FeishuStore(join(dir, "state.json"), () => options.now ?? NOW);
          await store.load();
          await store.update((draft) => {
            draft.followups.push(...options.followups);
            draft.meta.myOpenId = "ou_me";
          });
        }
        return store.snapshot();
      },
      snapshot: () => store!.snapshot(),
      update: (mutate: (draft: StoredState) => void) => store!.update(mutate),
    } as unknown as FeishuStore,
    getSettings: async () => settings(options.overrides),
    getClient: () =>
      ({
        whoami: async () => larkIdentity({ userName: "我", openId: "ou_me" }),
        autoIdentity: async () => larkIdentity({ identity: "bot" }),
        getChatInfo: async () => ({ chatMode: "", name: "", groupMessageType: "" }),
    getMessages: async () => [],
    listChatMessages: async () => [],
      listThreadMessages: async () => [],
        searchMessages: async () => [],
        getMessagesReadStatus: async () => null,
      }) as LarkClient,
    wake: async (agentId, text) => {
      wakes.push({ agentId, text });
    },
    log: () => undefined,
    now: () => options.now ?? NOW,
  });
  return {
    get store() {
      return store!;
    },
    engine,
    wakes,
    cleanup: () => holder.cleanup(),
  };
}

test("idle conversations close once and stay closed", async () => {
  const fixture = lifecycleEngine({
    followups: [
      followup({
        id: "idle",
        chatId: "oc_idle",
        threadId: "",
        createdAt: NOW - 40 * HOUR,
        lastReplyAt: NOW - 30 * HOUR,
      }),
    ],
    overrides: {
      followupIdleCloseEnabled: true,
      followupIdleCloseHours: 24,
      followupMaxRepliesEnabled: false,
      followupTimeoutEnabled: false,
    },
  });
  try {
    await fixture.engine.pollOnce();
    assert.equal(fixture.wakes.length, 1);
    assert.match(fixture.wakes[0]?.text ?? "", /自然收尾/);
    const closed = fixture.store.snapshot().followups[0];
    assert.equal(closed?.status, "closed");
    assert.equal(closed?.closedAt, NOW);

    await fixture.engine.pollOnce();
    assert.equal(fixture.wakes.length, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("reaching the reply limit closes the follow-up with a hint", async () => {
  const fixture = lifecycleEngine({
    followups: [
      followup({
        id: "busy",
        chatId: "oc_busy",
        threadId: "",
        createdAt: NOW - HOUR,
        replyCount: 10,
      }),
    ],
    overrides: { followupMaxReplies: 10, followupMaxRepliesEnabled: true },
  });
  try {
    await fixture.engine.pollOnce();
    assert.equal(fixture.wakes.length, 1);
    assert.match(fixture.wakes[0]?.text ?? "", /轮次上限/);
    assert.equal(fixture.store.snapshot().followups[0]?.status, "closed");
  } finally {
    await fixture.cleanup();
  }
});

test("the reply limit can be turned off", async () => {
  const fixture = lifecycleEngine({
    followups: [
      followup({
        id: "busy",
        chatId: "oc_busy",
        threadId: "",
        createdAt: NOW - HOUR,
        replyCount: 50,
      }),
    ],
    overrides: { followupMaxRepliesEnabled: false },
  });
  try {
    await fixture.engine.pollOnce();
    assert.equal(fixture.wakes.length, 0);
    assert.equal(fixture.store.snapshot().followups[0]?.status, "active");
  } finally {
    await fixture.cleanup();
  }
});

test("the inbox state is ordered newest first", async () => {
  const { service, store, cleanup } = await serviceFixture();
  try {
    await store.update((draft) => {
      draft.inboxItems = [
        inboxItem({ messageId: "om_old", seenAt: NOW - 3 * HOUR, createTime: "2026-01-01 09:00" }),
        inboxItem({ messageId: "om_mid", seenAt: NOW - 2 * HOUR, createTime: "2026-01-01 10:00" }),
        inboxItem({ messageId: "om_new", seenAt: NOW - HOUR, createTime: "2026-01-01 11:00" }),
      ];
    });

    const state = await service.state();
    assert.deepEqual(
      state.inboxItems.map((item) => item.messageId),
      ["om_new", "om_mid", "om_old"],
    );
    assert.deepEqual(
      (await service.inboxItems("new")).map((item) => item.messageId),
      ["om_new", "om_mid", "om_old"],
    );
  } finally {
    await cleanup();
  }
});

test("one poll batch orders by the Feishu timestamp", async () => {
  const { service, store, cleanup } = await serviceFixture();
  try {
    const seenAt = NOW - HOUR;
    await store.update((draft) => {
      draft.inboxItems = [
        inboxItem({ messageId: "om_09", seenAt, createTime: "2026-01-01 09:00" }),
        inboxItem({ messageId: "om_11", seenAt, createTime: "2026-01-01 11:00" }),
        inboxItem({ messageId: "om_10", seenAt, createTime: "2026-01-01 10:00" }),
      ];
    });

    const state = await service.state();
    assert.deepEqual(
      state.inboxItems.map((item) => item.messageId),
      ["om_11", "om_10", "om_09"],
    );
  } finally {
    await cleanup();
  }
});

test("agent hooks release follow-ups only on archive, never on runtime close", () => {
  const source = readFileSync(join(process.cwd(), "index.server.ts"), "utf8");
  // Paseo recycles an idle agent runtime after ~1h (`Collected idle agent runtime`),
  // firing agent.close.after even though the sleeping session can be woken again.
  assert.equal(source.includes('addHook("agent.close.after"'), false);
  assert.equal(source.includes('addHook("agent.archive.after"'), true);
  const archiveBlock = source.slice(source.indexOf('addHook("agent.archive.after"'));
  assert.equal(archiveBlock.includes("releaseFollowupsOfAgent(payload.agent.id)"), true);
});
