import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  InboxEngine,
  inboxPriorityFor,
  matchesGroupAllowlist,
  parseGroupAllowlist,
  resolveInboxPollPlan,
  selectInboxCandidates,
} from "../server/inbox-engine.ts";
import type { InboxCandidateOptions } from "../server/inbox-engine.ts";
import type { LarkClient } from "../server/lark-client.ts";
import { FeishuFollowupService } from "../server/service.ts";
import { FeishuStore } from "../server/store.ts";
import type { InboxItem } from "../shared/types.ts";
import { message, settings, tempDir } from "./helpers.ts";

const NOW = 20_000_000_000;
const HOUR = 3_600_000;

function candidates(): InboxCandidateOptions {
  return {
    myOpenId: "ou_me",
    includeP2p: true,
    includeMentions: true,
    includeGroupMessages: true,
    groupAllowlist: [],
    filterBots: true,
    knownIds: new Set<string>(),
    consumedByFollowups: new Set<string>(),
  };
}

function searchableClient(messages: ReturnType<typeof message>[]): {
  client: LarkClient;
  inputs: Array<{ chatType?: string; isAtMe?: boolean; startTime?: number }>;
} {
  const inputs: Array<{ chatType?: string; isAtMe?: boolean; startTime?: number }> = [];
  return {
    inputs,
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
      searchMessages: async (input) => {
        inputs.push({
          chatType: input.chatType,
          isAtMe: input.isAtMe,
          startTime: input.startTime,
        });
        return messages.map((item) => ({ ...item }));
      },
      getMessagesReadStatus: async () => null,
    },
  };
}

test("inbox has three priority tiers", () => {
  assert.equal(inboxPriorityFor(message({ chatType: "p2p" })), "high");
  assert.equal(inboxPriorityFor(message({ chatType: "group", mentionedMe: true })), "medium");
  assert.equal(inboxPriorityFor(message({ chatType: "group", mentionedMe: false })), "low");
});

test("the same message from both group searches keeps the mention tier", () => {
  const mention = message({ messageId: "om_same", chatType: "group", mentionedMe: true });
  const plain = message({ messageId: "om_same", chatType: "group", mentionedMe: false });
  for (const list of [
    [mention, plain],
    [plain, mention],
  ]) {
    const result = selectInboxCandidates(list, candidates());
    assert.equal(result.length, 1);
    assert.equal(inboxPriorityFor(result[0]!), "medium");
    assert.equal(result[0]?.mentionedMe, true);
  }
});

test("plain group traffic is dropped when the toggle is off", () => {
  const plain = message({ messageId: "om_plain", chatType: "group", mentionedMe: false });
  const result = selectInboxCandidates([plain], {
    ...candidates(),
    includeGroupMessages: false,
  });
  assert.deepEqual(result, []);
});

test("group allowlist parses separators and filters by id or name", () => {
  assert.deepEqual(parseGroupAllowlist(" 项目群,oc_abc\n\n , 值班 "), ["项目群", "oc_abc", "值班"]);
  const options = { ...candidates(), groupAllowlist: ["项目", "oc_exact"] };
  assert.equal(
    matchesGroupAllowlist(message({ chatType: "group", chatName: "核心项目群" }), options.groupAllowlist),
    true,
  );
  assert.equal(
    matchesGroupAllowlist(
      message({ chatType: "group", chatId: "oc_exact", chatName: "随便" }),
      options.groupAllowlist,
    ),
    true,
  );
  assert.equal(
    matchesGroupAllowlist(message({ chatType: "group", chatName: "闲聊群" }), options.groupAllowlist),
    false,
  );

  const kept = selectInboxCandidates(
    [
      message({ messageId: "om_keep", chatType: "group", chatName: "项目群", mentionedMe: false }),
      message({ messageId: "om_drop", chatType: "group", chatName: "闲聊群", mentionedMe: false }),
    ],
    options,
  );
  assert.deepEqual(
    kept.map((item) => item.messageId),
    ["om_keep"],
  );
});

test("low priority group traffic never triggers auto triage", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    const fake = searchableClient([
      message({ messageId: "om_low", chatType: "group", chatName: "项目群", content: "随口一说" }),
    ]);
    const wakes: string[] = [];
    const engine = new InboxEngine({
      store,
      getSettings: async () =>
        settings({
          inboxIncludeP2p: false,
          inboxIncludeMentions: false,
          inboxIncludeGroupMessages: true,
          inboxAutoTriageEnabled: true,
          inboxAutoTriageTargetAgentId: "agent-1",
        }),
      getClient: () => fake.client,
      wake: async (agentId) => {
        wakes.push(agentId);
      },
      createAgent: async () => ({ agentId: "" }),
      log: () => undefined,
      now: () => NOW,
    });
    await engine.pollOnce();
    const state = store.snapshot();
    assert.equal(state.inboxItems.length, 1);
    assert.equal(state.inboxItems[0]?.priority, "low");
    assert.equal(wakes.length, 0);
    assert.equal(state.inboxItems[0]?.triagedAt, null);
  } finally {
    await cleanup();
  }
});

test("poll plan is normal on first install and on an online tick", () => {
  const first = resolveInboxPollPlan({
    now: NOW,
    lastPollAt: 0,
    settings: settings(),
    isStartup: true,
  });
  assert.equal(first.mode, "normal");
  assert.equal(first.includeP2p, true);
  assert.equal(first.includeGroupMessages, false);

  const online = resolveInboxPollPlan({
    now: NOW,
    lastPollAt: NOW - 60_000,
    settings: settings({ inboxIncludeGroupMessages: true }),
    isStartup: true,
  });
  assert.equal(online.mode, "normal");
  assert.equal(online.includeGroupMessages, true);
});

test("startup after a long gap becomes a bounded catch-up", () => {
  const plan = resolveInboxPollPlan({
    now: NOW,
    lastPollAt: NOW - 10 * HOUR,
    settings: settings({
      catchupIncludeP2p: false,
      catchupIncludeMentions: true,
      catchupIncludeGroupMessages: true,
      catchupMaxHours: 3,
    }),
    isStartup: true,
  });
  assert.equal(plan.mode, "catchup");
  assert.equal(plan.includeP2p, false);
  assert.equal(plan.includeMentions, true);
  assert.equal(plan.includeGroupMessages, true);
  assert.equal(plan.since, NOW - 3 * HOUR);

  const recent = resolveInboxPollPlan({
    now: NOW,
    lastPollAt: NOW - 2 * HOUR,
    settings: settings({ catchupMaxHours: 24 }),
    isStartup: true,
  });
  assert.equal(recent.since, NOW - 2 * HOUR - 60_000);
});

test("catch-up disabled skips the fetch and moves the cursor forward", () => {
  const plan = resolveInboxPollPlan({
    now: NOW,
    lastPollAt: NOW - 10 * HOUR,
    settings: settings({ catchupOnStartupEnabled: false }),
    isStartup: true,
  });
  assert.equal(plan.mode, "skip");
  assert.equal(plan.advanceCursorTo, NOW);
});

test("a big gap on a normal tick is not treated as startup", () => {
  const plan = resolveInboxPollPlan({
    now: NOW,
    lastPollAt: NOW - 10 * HOUR,
    settings: settings({ catchupOnStartupEnabled: false }),
    isStartup: false,
  });
  assert.equal(plan.mode, "normal");
});

test("startup skip advances the cursor without asking Feishu", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.cursors.inbox = NOW - 10 * HOUR;
    });
    const fake = searchableClient([]);
    const engine = new InboxEngine({
      store,
      getSettings: async () => settings({ catchupOnStartupEnabled: false }),
      getClient: () => fake.client,
      wake: async () => undefined,
      createAgent: async () => ({ agentId: "" }),
      log: () => undefined,
      now: () => NOW,
    });
    await engine.pollOnce();
    assert.equal(fake.inputs.length, 0);
    assert.equal(store.snapshot().cursors.inbox, NOW);
  } finally {
    await cleanup();
  }
});

test("startup catch-up searches with the catch-up toggles", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.cursors.inbox = NOW - 10 * HOUR;
    });
    const fake = searchableClient([
      message({ messageId: "om_p2p", chatType: "p2p", chatName: "私聊" }),
    ]);
    const engine = new InboxEngine({
      store,
      getSettings: async () =>
        settings({
          inboxIncludeP2p: false,
          catchupIncludeP2p: true,
          catchupIncludeMentions: false,
          catchupMaxHours: 2,
        }),
      getClient: () => fake.client,
      wake: async () => undefined,
      createAgent: async () => ({ agentId: "" }),
      log: () => undefined,
      now: () => NOW,
    });
    await engine.pollOnce();
    assert.equal(fake.inputs.length, 1);
    assert.equal(fake.inputs[0]?.chatType, "p2p");
    assert.equal(fake.inputs[0]?.startTime, NOW - 2 * HOUR);
    assert.equal(store.snapshot().cursors.inbox, NOW);
  } finally {
    await cleanup();
  }
});

test("sidebar badge counts high and medium but not low", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    const base: Omit<InboxItem, "messageId" | "priority"> = {
      chatId: "oc_1",
      chatType: "group",
      chatName: "项目群",
      threadId: "",
      senderId: "ou_peer",
      senderName: "同事",
      content: "消息",
      createTime: "",
      seenAt: NOW,
      status: "new",
      isMention: false,
      appLink: "",
      dispatchedAt: null,
      dispatchedAgentId: "",
      triagedAt: null,
    };
    await store.update((draft) => {
      draft.inboxItems.push(
        { ...base, messageId: "om_high", chatType: "p2p", priority: "high" },
        { ...base, messageId: "om_medium", priority: "medium", isMention: true },
        { ...base, messageId: "om_low", priority: "low" },
      );
    });
    const service = new FeishuFollowupService({
      stateFile: join(dir, "state.json"),
      getSettings: async () => settings(),
      getPaseo: () => null,
      log: () => undefined,
      now: () => NOW,
    });
    await service.load();
    const state = await service.state();
    assert.equal(state.counts.newInbox, 3);
    assert.equal(state.counts.newBadgeInbox, 2);
  } finally {
    await cleanup();
  }
});
