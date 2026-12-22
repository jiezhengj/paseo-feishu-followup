import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  FEISHU_SYSTEM_PROMPT,
  upsertFeishuSystemPrompt,
} from "../server/agent-tools.ts";
import { estimateMonthlyCalls, recordApiMetrics, rollApiMetricsDay } from "../server/api-metrics.ts";
import { BotEventEngine, parseBotMessageEvent } from "../server/bot-event-engine.ts";
import { FollowupEngine, resolveFollowupIntervalMs } from "../server/followup-engine.ts";
import { InboxEngine, resolveInboxPollDelayMs } from "../server/inbox-engine.ts";
import {
  createLarkClient,
  isQuotaExceededError,
  LarkCliError,
  type ApiCallEvent,
  type LarkClient,
  type LarkRunner,
  type SearchMessagesInput,
} from "../server/lark-client.ts";
import { FeishuFollowupService } from "../server/service.ts";
import { createEmptyApiMetrics, FeishuStore } from "../server/store.ts";
import {
  DEFAULT_SETTINGS,
  feishuSettingsSchema,
  type FeishuSettingsValues,
} from "../shared/settings.ts";
import type { GroupBinding, StoredState } from "../shared/types.ts";
import {
  followup,
  larkIdentity,
  message,
  settings,
  stubSpawn,
  tempDir,
} from "./helpers.ts";

const NOW = Date.UTC(2026, 11, 14, 10, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

test("searchMessageIds calls raw POST /open-apis/im/v1/messages/search and skips enrichment", async () => {
  const calls: Array<{ args: readonly string[] }> = [];
  const events: ApiCallEvent[] = [];
  const runner: LarkRunner = async (_cmd, args) => {
    calls.push({ args });
    return {
      stdout: JSON.stringify({ ok: true, data: { items: ["om_1", "om_2", "om_1"] } }),
      stderr: "",
    };
  };

  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "work",
    runner,
    onApiCall: (event) => events.push(event),
  });

  const ids = await client.searchMessageIds!({
    chatIds: ["oc_1", "oc_2"],
    chatType: "group",
    isAtMe: true,
    excludeBotSender: true,
    startTime: NOW - HOUR,
    endTime: NOW,
    pageSize: 30,
  });

  assert.deepEqual(ids, ["om_1", "om_2"]);
  assert.equal(calls.length, 1);
  const args = calls[0]!.args;
  assert.deepEqual(args.slice(0, 7), [
    "--profile",
    "work",
    "--as",
    "user",
    "api",
    "POST",
    "/open-apis/im/v1/messages/search",
  ]);
  const dataArg = JSON.parse(args[args.indexOf("--data") + 1]!);
  assert.deepEqual(dataArg.filter.chat_ids, ["oc_1", "oc_2"]);
  assert.equal(dataArg.filter.chat_type, "group");
  assert.equal(dataArg.filter.is_at_me, true);
  assert.deepEqual(dataArg.filter.exclude_from_types, ["bot"]);
  assert.deepEqual(events, [
    { method: "search", count: 1, quotaExceeded: false, succeeded: true },
  ]);
});

test("checkBotInChat lists the bot's joined chats with --as bot, caches 5 minutes and honors forceRefresh", async () => {
  const calls: Array<{ args: readonly string[] }> = [];
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: async (_cmd, args) => {
      calls.push({ args });
      return {
        stdout: JSON.stringify({
          ok: true,
          identity: "bot",
          data: {
            chats: [
              { chat_id: "oc_team", name: "核心群" },
              { chat_id: "oc_other", name: "别的群" },
            ],
            has_more: false,
          },
        }),
        stderr: "",
      };
    },
  });

  const ok = await client.checkBotInChat!("oc_team");
  assert.deepEqual(ok, { inChat: true, chatName: "核心群", reason: "" });
  assert.deepEqual(calls[0]?.args, ["--as", "bot", "im", "+chat-list", "--page-all", "--json"]);

  // A chat absent from the bot's joined list is truly not a member (unlike `chats get --as bot`, which returns ok:true).
  const missing = await client.checkBotInChat!("oc_not_joined");
  assert.equal(missing.inChat, false);
  assert.match(missing.reason, /不在该群/);
  assert.equal(calls.length, 1, "second lookup within 5 minutes reuses the cached chat list");

  // forceRefresh bypasses the 5-minute cache.
  await client.checkBotInChat!("oc_not_joined", { forceRefresh: true });
  assert.equal(calls.length, 2);
});

test("checkBotInChat accepts data.items as well and reports call failures", async () => {
  const itemsClient = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: async () => ({
      stdout: JSON.stringify({ ok: true, data: { items: [{ chat_id: "oc_items", name: "条目群" }] } }),
      stderr: "",
    }),
  });
  const found = await itemsClient.checkBotInChat!("oc_items");
  assert.deepEqual(found, { inChat: true, chatName: "条目群", reason: "" });

  const failClient = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: async () => ({
      stdout: JSON.stringify({ ok: false, error: { code: 99991672, message: "permission denied" } }),
      stderr: "",
    }),
  });
  const failed = await failClient.checkBotInChat!("oc_team");
  assert.equal(failed.inChat, false);
  assert.match(failed.reason, /permission denied/);
});

test("quota error 99991403 is classified as LarkCliError('quota') and reported to metrics", async () => {
  const events: ApiCallEvent[] = [];
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: async () => ({
      stdout: JSON.stringify({
        ok: false,
        error: { code: 99991403, message: "This month's API call quota has been exceeded" },
      }),
      stderr: "",
    }),
    onApiCall: (event) => events.push(event),
  });

  await assert.rejects(
    () => client.searchMessageIds!({ chatType: "p2p" }),
    (err: unknown) => err instanceof LarkCliError && err.code === "quota" && isQuotaExceededError(err),
  );
  assert.deepEqual(events, [
    { method: "search", count: 1, quotaExceeded: true, succeeded: false },
  ]);
});

test("InboxEngine two-phase fetch skips mget when all searched IDs are already known and caches chat names", async () => {
  const { dir, cleanup } = await tempDir();
  const searchInputs: SearchMessagesInput[] = [];
  const mgetCalls: string[][] = [];
  const chatInfoCalls: string[] = [];

  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
    });

    let returnedIds = ["om_1"];
    const client = {
      whoami: async () => larkIdentity({ openId: "ou_me" }),
      searchMessageIds: async (input: SearchMessagesInput) => {
        searchInputs.push(input);
        return input.chatType === "group" ? returnedIds : [];
      },
      getMessages: async (ids: readonly string[]) => {
        mgetCalls.push([...ids]);
        return ids.map((id) =>
          message({
            messageId: id,
            chatId: "oc_proj",
            chatType: "group",
            chatName: "",
            senderId: "ou_peer",
          }),
        );
      },
      getChatInfo: async (chatId: string) => {
        chatInfoCalls.push(chatId);
        return { chatMode: "group", name: "研发群", groupMessageType: "" };
      },
    } as unknown as LarkClient;

    const engine = new InboxEngine({
      store,
      getSettings: async () => settings({ inboxIncludeP2p: false, inboxIncludeMentions: true, inboxFilterBots: true }),
      getClient: () => client,
      wake: async () => undefined,
      createAgent: async () => ({ agentId: "" }),
      log: () => undefined,
      now: () => NOW,
    });

    // Poll 1: om_1 is new -> 1 mget + 1 getChatInfo (cached).
    await engine.pollOnce();
    assert.equal(searchInputs[0]?.excludeBotSender, true);
    assert.deepEqual(mgetCalls, [["om_1"]]);
    assert.deepEqual(chatInfoCalls, ["oc_proj"]);
    assert.equal(store.snapshot().inboxItems[0]?.chatName, "研发群");

    // Poll 2: overlap window returns om_1 again -> 0 mget, 0 getChatInfo!
    await engine.pollOnce();
    assert.equal(mgetCalls.length, 1);
    assert.equal(chatInfoCalls.length, 1);

    // Poll 3: om_2 arrives in the same group -> 1 mget for ONLY om_2, 0 getChatInfo (cache hit)!
    returnedIds = ["om_1", "om_2"];
    await engine.pollOnce();
    assert.deepEqual(mgetCalls, [["om_1"], ["om_2"]]);
    assert.equal(chatInfoCalls.length, 1);
    assert.equal(store.snapshot().inboxItems.length, 2);
    assert.equal(store.snapshot().inboxItems[1]?.chatName, "研发群");
  } finally {
    await cleanup();
  }
});

test("resolveInboxPollDelayMs keeps base under 2h idle, caps at 3 minutes and keeps quota circuit breaker", () => {
  assert.equal(
    resolveInboxPollDelayMs({ baseSeconds: 60, idleMs: 5 * MIN, quotaBackoffUntil: 0, now: NOW }),
    60_000,
  );
  assert.equal(
    resolveInboxPollDelayMs({ baseSeconds: 60, idleMs: 119 * MIN, quotaBackoffUntil: 0, now: NOW }),
    60_000,
  );
  assert.equal(
    resolveInboxPollDelayMs({ baseSeconds: 60, idleMs: 180 * MIN, quotaBackoffUntil: 0, now: NOW }),
    120_000,
  );
  // Doubling is capped at 180 seconds even for a large base interval.
  assert.equal(
    resolveInboxPollDelayMs({ baseSeconds: 180, idleMs: 180 * MIN, quotaBackoffUntil: 0, now: NOW }),
    180_000,
  );
  assert.equal(
    resolveInboxPollDelayMs({
      baseSeconds: 60,
      idleMs: 0,
      quotaBackoffUntil: NOW + 30 * MIN,
      now: NOW,
    }),
    30 * MIN,
  );
});

test("resolveFollowupIntervalMs keeps base under 1h, widens to 2 minutes then caps at 3 minutes", () => {
  assert.equal(resolveFollowupIntervalMs({ createdAt: NOW - 5 * MIN, lastReplyAt: null }, 60, NOW), 60_000);
  assert.equal(resolveFollowupIntervalMs({ createdAt: NOW - 59 * MIN, lastReplyAt: null }, 60, NOW), 60_000);
  assert.equal(resolveFollowupIntervalMs({ createdAt: NOW - 60 * MIN, lastReplyAt: null }, 60, NOW), 120_000);
  assert.equal(resolveFollowupIntervalMs({ createdAt: NOW - 2 * HOUR, lastReplyAt: null }, 60, NOW), 120_000);
  assert.equal(resolveFollowupIntervalMs({ createdAt: NOW - 8 * HOUR, lastReplyAt: null }, 60, NOW), 180_000);
  // A larger base interval is never shrunk by the backoff.
  assert.equal(resolveFollowupIntervalMs({ createdAt: NOW - 8 * HOUR, lastReplyAt: null }, 300, NOW), 300_000);
  // A fresh reply resets the backoff back to the base interval.
  assert.equal(
    resolveFollowupIntervalMs({ createdAt: NOW - 8 * HOUR, lastReplyAt: NOW - 2 * MIN }, 60, NOW),
    60_000,
  );
});

test("FollowupEngine batch-probes multiple non-thread chats with 1 search call", async () => {
  const { dir, cleanup } = await tempDir();
  const searchCalls: SearchMessagesInput[] = [];
  const mgetCalls: string[][] = [];
  const listCalls: string[] = [];
  const wakes: Array<{ agentId: string; text: string }> = [];

  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.followups = [
        followup({ id: "f1", chatId: "oc_a", threadId: "", targetAgentId: "agent_a", createdAt: NOW - 5 * MIN, baselineMessageIds: ["om_a0"] }),
        followup({ id: "f2", chatId: "oc_b", threadId: "", targetAgentId: "agent_b", createdAt: NOW - 5 * MIN, baselineMessageIds: ["om_b0"] }),
      ];
    });

    const client = {
      whoami: async () => larkIdentity({ openId: "ou_me" }),
      searchMessageIds: async (input: SearchMessagesInput) => {
        searchCalls.push(input);
        return ["om_a0", "om_b1"];
      },
      getMessages: async (ids: readonly string[]) => {
        mgetCalls.push([...ids]);
        return [
          message({ messageId: "om_b1", chatId: "oc_b", threadId: "", senderId: "ou_other", content: "已完成" }),
        ];
      },
      listChatMessages: async ({ chatId }: { chatId: string }) => {
        listCalls.push(chatId);
        return [];
      },
    } as unknown as LarkClient;

    const engine = new FollowupEngine({
      store,
      getSettings: async () => settings(),
      getClient: () => client,
      wake: async (agentId, text) => {
        wakes.push({ agentId, text });
      },
      log: () => undefined,
      now: () => NOW,
    });

    await engine.pollOnce();
    assert.equal(searchCalls.length, 1);
    assert.deepEqual(searchCalls[0]?.chatIds, ["oc_a", "oc_b"]);
    assert.equal(listCalls.length, 0);
    assert.deepEqual(mgetCalls, [["om_b1"]]);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]?.agentId, "agent_b");
  } finally {
    await cleanup();
  }
});

test("parseBotMessageEvent extracts mention and ignores malformed lines", () => {
  assert.equal(parseBotMessageEvent("not json", "ou_me"), null);
  const parsed = parseBotMessageEvent(
    JSON.stringify({
      message_id: "om_9",
      chat_id: "oc_g",
      chat_type: "group",
      sender_id: "ou_u",
      sender_type: "user",
      content: "hello",
      mentions: [{ id: "ou_me", key: "@_user_1", name: "Me" }],
    }),
    "ou_me",
  );
  assert.equal(parsed?.messageId, "om_9");
  assert.equal(parsed?.mentionedMe, true);
  assert.equal(parsed?.isBot, false);
});

test("api-metrics records counts, rolls over days, and estimates monthly volume", () => {
  const day1 = Date.UTC(2026, 11, 13, 12, 0, 0);
  const day2 = Date.UTC(2026, 11, 14, 12, 0, 0);
  let metrics = createEmptyApiMetrics();
  metrics = recordApiMetrics(metrics, { source: "inbox", method: "search", count: 100, now: day1 });
  metrics = recordApiMetrics(metrics, { source: "followup", method: "listThread", count: 20, now: day1 });
  assert.equal(metrics.todayTotal, 120);
  assert.equal(metrics.bySource.inbox, 100);
  assert.equal(metrics.byMethod.listThread, 20);

  const rolled = rollApiMetricsDay(metrics, day2);
  assert.equal(rolled.todayTotal, 0);
  assert.equal(rolled.recentDays.length, 1);
  assert.equal(rolled.recentDays[0]?.total, 120);

  const day2Metrics = recordApiMetrics(rolled, { source: "inbox", method: "search", count: 80, now: day2 });
  assert.equal(estimateMonthlyCalls(day2Metrics, day2), 3000);
});

test("api-metrics clears lastQuotaErrorAt once a call succeeds again", () => {
  const start = Date.UTC(2026, 11, 14, 10, 0, 0);
  let metrics = createEmptyApiMetrics();
  metrics = recordApiMetrics(metrics, {
    source: "inbox",
    method: "search",
    count: 1,
    quotaExceeded: true,
    succeeded: false,
    now: start,
  });
  assert.equal(metrics.lastQuotaErrorAt, start);

  const recoveredAt = start + 5 * MIN;
  metrics = recordApiMetrics(metrics, {
    source: "inbox",
    method: "search",
    count: 1,
    quotaExceeded: false,
    succeeded: true,
    now: recoveredAt,
  });
  assert.equal(metrics.lastQuotaErrorAt, null);
});

test("api-metrics keeps the previous quota error on ordinary non-quota failures", () => {
  const start = Date.UTC(2026, 11, 14, 10, 0, 0);
  let metrics = createEmptyApiMetrics();
  metrics = recordApiMetrics(metrics, {
    source: "followup",
    method: "listThread",
    count: 1,
    quotaExceeded: true,
    succeeded: false,
    now: start,
  });

  const failureAt = start + 2 * MIN;
  metrics = recordApiMetrics(metrics, {
    source: "followup",
    method: "listThread",
    count: 1,
    quotaExceeded: false,
    succeeded: false,
    now: failureAt,
  });
  assert.equal(metrics.lastQuotaErrorAt, start);

  // Reaching the 30-minute mark alone does not clear it; only a success does.
  metrics = recordApiMetrics(metrics, {
    source: "followup",
    method: "listThread",
    count: 1,
    quotaExceeded: false,
    succeeded: false,
    now: start + 31 * MIN,
  });
  assert.equal(metrics.lastQuotaErrorAt, start);
});

test("rollApiMetricsDay drops a quota error older than 30 minutes", () => {
  // Local-time constructors so the date keys really cross local midnight.
  const day1 = new Date(2026, 11, 13, 23, 50, 0).getTime();
  const day2 = new Date(2026, 11, 14, 0, 5, 0).getTime(); // 15 min later: still fresh
  const day2Late = new Date(2026, 11, 14, 0, 30, 0).getTime(); // 40 min later: stale

  const withError = recordApiMetrics(createEmptyApiMetrics(), {
    source: "inbox",
    method: "search",
    count: 1,
    quotaExceeded: true,
    succeeded: false,
    now: day1,
  });
  assert.equal(withError.lastQuotaErrorAt, day1);

  const freshRoll = rollApiMetricsDay(withError, day2);
  assert.equal(freshRoll.lastQuotaErrorAt, day1);

  const staleRoll = rollApiMetricsDay(withError, day2Late);
  assert.equal(staleRoll.lastQuotaErrorAt, null);
  assert.equal(staleRoll.recentDays[0]?.total, 1);
});

test("bot-backed group followups are skipped by FollowupEngine polling and woken by BotEventEngine", async () => {
  const { dir, cleanup } = await tempDir();
  const wakes: Array<{ agentId: string; text: string }> = [];
  let listCalls = 0;

  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.followups = [
        followup({
          id: "f_bot",
          chatId: "oc_bot_group",
          threadId: "",
          targetAgentId: "agent_bot_f",
          createdAt: NOW - 5 * MIN,
          botBacked: true,
          baselineMessageIds: ["om_base"],
        }),
      ];
    });

    const pollEngine = new FollowupEngine({
      store,
      getSettings: async () => settings(),
      getClient: () =>
        ({
          whoami: async () => larkIdentity({ openId: "ou_me" }),
          listChatMessages: async () => {
            listCalls += 1;
            return [];
          },
          listThreadMessages: async () => {
            listCalls += 1;
            return [];
          },
        }) as unknown as LarkClient,
      wake: async (agentId, text) => {
        wakes.push({ agentId, text });
      },
      log: () => undefined,
      now: () => NOW,
      isBotEventsReady: () => true,
    });

    // Polling skips botBacked followups while the event stream is ready -> 0 list API calls!
    await pollEngine.pollOnce({ force: true });
    assert.equal(listCalls, 0);
    assert.equal(wakes.length, 0);

    // BotEventEngine delivers the reply in real time -> wakes agent & updates followup!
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
        message_id: "om_reply_live",
        chat_id: "oc_bot_group",
        chat_type: "group",
        sender_id: "ou_colleague",
        sender_type: "user",
        content: "已确认方案",
      }),
    );
    assert.equal(delivered, true);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]?.agentId, "agent_bot_f");
    assert.match(wakes[0]?.text ?? "", /已确认方案/);
    assert.equal(store.snapshot().followups[0]?.replyCount, 1);
  } finally {
    await cleanup();
  }
});

test("service.watch reuses 24h chatCache and marks botBacked when app bot is in group", async () => {
  const { dir, cleanup } = await tempDir();
  let chatInfoCalls = 0;
  let botCheckCalls = 0;

  try {
    const service = new FeishuFollowupService({
      stateFile: join(dir, "state.json"),
      spawnFn: stubSpawn(),
      getSettings: async () => settings(),
      getPaseo: () => null,
      createClient: () =>
        ({
          listChatMessages: async () => [],
          listThreadMessages: async () => [],
          getChatInfo: async () => {
            chatInfoCalls += 1;
            return { chatMode: "group", name: "测试群", groupMessageType: "chat" };
          },
          checkBotInChat: async () => {
            botCheckCalls += 1;
            return { inChat: true, chatName: "测试群", reason: "" };
          },
        }) as unknown as LarkClient,
      log: () => undefined,
      now: () => NOW,
    });
    await service.load();

    const first = await service.watch({ chatId: "oc_test", targetAgentId: "agent_1" });
    assert.equal(first.followup.botBacked, true);
    assert.equal(chatInfoCalls, 1);
    assert.equal(botCheckCalls, 1);

    // Second watch on the same chat hits 24h cache -> 0 extra getChatInfo & 0 extra checkBotInChat!
    const second = await service.watch({ chatId: "oc_test", targetAgentId: "agent_2" });
    assert.equal(second.followup.botBacked, true);
    assert.equal(chatInfoCalls, 1);
    assert.equal(botCheckCalls, 1);
    service.stop();
  } finally {
    await cleanup();
  }
});

test("FEISHU_SYSTEM_PROMPT includes quota-saving discipline for agent lark-cli calls", () => {
  assert.match(FEISHU_SYSTEM_PROMPT, /--no-reactions/);
  assert.match(FEISHU_SYSTEM_PROMPT, /--page-size/);
  assert.match(FEISHU_SYSTEM_PROMPT, /Webhook/);
});


/** Minimal enabled group binding used by the unbound-inbox regression tests. */
function groupBinding(overrides: Partial<GroupBinding> = {}): GroupBinding {
  return {
    id: "binding_1",
    chatId: "oc_bound",
    chatName: "绑定群",
    targetAgentId: "agent_bound",
    enabled: true,
    triggerOnMention: true,
    triggerOnAllMessages: false,
    replyMode: "draft_only",
    createdAt: NOW - HOUR,
    updatedAt: NOW - HOUR,
    lastTriggeredAt: null,
    triggerCount: 0,
    ...overrides,
  };
}

async function botEngineHarness(
  overrides: Partial<FeishuSettingsValues> = {},
  seed: (draft: StoredState) => void = () => undefined,
): Promise<{
  store: FeishuStore;
  engine: BotEventEngine;
  wakes: Array<{ agentId: string; text: string }>;
  cleanup: () => Promise<void>;
}> {
  const { dir, cleanup } = await tempDir();
  const wakes: Array<{ agentId: string; text: string }> = [];
  const store = new FeishuStore(join(dir, "state.json"), () => NOW);
  await store.load();
  await store.update((draft) => {
    draft.meta.myOpenId = "ou_me";
    seed(draft);
  });
  const engine = new BotEventEngine({
    store,
    getSettings: async () => settings(overrides),
    wake: async (agentId, text) => {
      wakes.push({ agentId, text });
    },
    log: () => undefined,
    now: () => NOW,
    coalesceDelayMs: 0,
  });
  return { store, engine, wakes, cleanup };
}

function mentionEvent(messageId: string, chatId: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    message_id: messageId,
    chat_id: chatId,
    chat_type: "group",
    sender_id: "ou_peer",
    sender_type: "user",
    content: "@我 帮忙看下",
    mentions: [{ id: "ou_me", key: "@_user_1" }],
    ...extra,
  });
}

function plainEvent(messageId: string, chatId: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    message_id: messageId,
    chat_id: chatId,
    chat_type: "group",
    sender_id: "ou_peer",
    sender_type: "user",
    content: "群里随便聊聊",
    ...extra,
  });
}

test("unbound group mentions reach the inbox with zero bindings, zero wakes and zero API calls", async () => {
  const h = await botEngineHarness();
  try {
    const delivered = await h.engine.handleEventLine(mentionEvent("om_free_at", "oc_free_group"));

    assert.equal(delivered, true);
    assert.equal(h.wakes.length, 0);

    const items = h.store.snapshot().inboxItems;
    assert.equal(items.length, 1);
    assert.equal(items[0]?.messageId, "om_free_at");
    assert.equal(items[0]?.chatId, "oc_free_group");
    assert.equal(items[0]?.priority, "medium");
    assert.equal(items[0]?.isMention, true);
    assert.equal(items[0]?.dispatchedAt, null);
    assert.equal(items[0]?.dispatchedAgentId, "");
    assert.deepEqual(h.store.snapshot().seenMessageIds, ["om_free_at"]);
  } finally {
    await h.cleanup();
  }
});

test("plain group traffic only enters the inbox when the group toggle and allowlist allow it", async () => {
  const off = await botEngineHarness();
  try {
    assert.equal(await off.engine.handleEventLine(plainEvent("om_plain_off", "oc_free_group")), false);
    assert.equal(off.store.snapshot().inboxItems.length, 0);
  } finally {
    await off.cleanup();
  }

  const allowlistMiss = await botEngineHarness({
    inboxIncludeGroupMessages: true,
    inboxGroupAllowlist: "别的群",
  });
  try {
    assert.equal(
      await allowlistMiss.engine.handleEventLine(plainEvent("om_plain_miss", "oc_free_group", { chat_name: "闲聊群" })),
      false,
    );
    assert.equal(allowlistMiss.store.snapshot().inboxItems.length, 0);
  } finally {
    await allowlistMiss.cleanup();
  }

  const allowed = await botEngineHarness({
    inboxIncludeGroupMessages: true,
    inboxGroupAllowlist: "闲聊群",
  });
  try {
    const delivered = await allowed.engine.handleEventLine(
      plainEvent("om_plain_in", "oc_free_group", { chat_name: "闲聊群" }),
    );
    assert.equal(delivered, true);
    const items = allowed.store.snapshot().inboxItems;
    assert.equal(items.length, 1);
    assert.equal(items[0]?.priority, "low");
    assert.equal(items[0]?.isMention, false);
  } finally {
    await allowed.cleanup();
  }
});

test("chat cache name is used for the inbox card without any Feishu API call", async () => {
  const h = await botEngineHarness({}, (draft) => {
    draft.chatCache.oc_free_group = {
      name: "缓存群名",
      chatMode: "group",
      groupMessageType: "chat",
      cachedAt: NOW - HOUR,
    };
  });
  try {
    await h.engine.handleEventLine(mentionEvent("om_cached", "oc_free_group"));
    assert.equal(h.store.snapshot().inboxItems[0]?.chatName, "缓存群名");
  } finally {
    await h.cleanup();
  }
});

test("muted chats, self messages, quiet hours and followup-consumed messages never auto-fill the inbox", async () => {
  const muted = await botEngineHarness({}, (draft) => {
    draft.mutedChats = [
      { chatId: "oc_free_group", chatName: "免打扰群", mutedAt: NOW - HOUR, expiresAt: NOW + HOUR },
    ];
  });
  try {
    assert.equal(await muted.engine.handleEventLine(mentionEvent("om_muted", "oc_free_group")), false);
    assert.equal(muted.store.snapshot().inboxItems.length, 0);
  } finally {
    await muted.cleanup();
  }

  const self = await botEngineHarness();
  try {
    assert.equal(
      await self.engine.handleEventLine(mentionEvent("om_self", "oc_free_group", { sender_id: "ou_me" })),
      false,
    );
    assert.equal(self.store.snapshot().inboxItems.length, 0);
  } finally {
    await self.cleanup();
  }

  const quiet = await botEngineHarness({
    quietHoursEnabled: true,
    quietHoursStart: "00:00",
    quietHoursEnd: "23:59",
  });
  try {
    assert.equal(await quiet.engine.handleEventLine(mentionEvent("om_quiet", "oc_free_group")), false);
    assert.equal(quiet.store.snapshot().inboxItems.length, 0);
  } finally {
    await quiet.cleanup();
  }

  const consumed = await botEngineHarness({}, (draft) => {
    draft.followups = [
      followup({
        id: "f_active",
        chatId: "oc_free_group",
        baselineMessageIds: ["om_consumed"],
        status: "active",
      }),
    ];
  });
  try {
    assert.equal(
      await consumed.engine.handleEventLine(mentionEvent("om_consumed", "oc_free_group")),
      false,
    );
    assert.equal(consumed.store.snapshot().inboxItems.length, 0);
  } finally {
    await consumed.cleanup();
  }
});

test("a matching binding never produces a duplicate inbox card", async () => {
  const h = await botEngineHarness({}, (draft) => {
    draft.groupBindings = [groupBinding({ chatId: "oc_bound", triggerOnAllMessages: true })];
  });
  try {
    assert.equal(await h.engine.handleEventLine(plainEvent("om_bound_once", "oc_bound")), true);
    assert.equal(h.wakes.length, 1);

    // Replaying the same event must not add a second card nor wake twice.
    assert.equal(await h.engine.handleEventLine(plainEvent("om_bound_once", "oc_bound")), false);
    assert.equal(h.wakes.length, 1);

    const items = h.store.snapshot().inboxItems;
    assert.equal(items.filter((item) => item.messageId === "om_bound_once").length, 1);
    assert.equal(items[0]?.dispatchedAgentId, "agent_bound");
    assert.equal(h.store.snapshot().groupBindings[0]?.triggerCount, 1);
  } finally {
    await h.cleanup();
  }
});

test("upsertFeishuSystemPrompt replaces a stale prompt in place and keeps other prompts", () => {
  const oldPrompt = "旧版提示词：用 watch_feishu_followup 建立跟进，lark-cli 发送消息后自动补建。";
  const merged = upsertFeishuSystemPrompt(["其他说明", oldPrompt, "结尾说明"]);

  assert.deepEqual(merged, ["其他说明", FEISHU_SYSTEM_PROMPT, "结尾说明"]);
});

test("upsertFeishuSystemPrompt collapses duplicate and historical copies into one", () => {
  const older = "更旧：watch_feishu_followup + lark-cli";
  const stale = "旧版：watch_feishu_followup + lark-cli 自动跟进";
  const merged = upsertFeishuSystemPrompt([older, "其他", stale, FEISHU_SYSTEM_PROMPT, stale]);

  assert.equal(merged.length, 2);
  assert.equal(merged[0], FEISHU_SYSTEM_PROMPT);
  assert.equal(merged[1], "其他");
  assert.equal(merged.filter((prompt) => prompt === FEISHU_SYSTEM_PROMPT).length, 1);
});

test("upsertFeishuSystemPrompt appends the latest prompt when none exists yet", () => {
  const merged = upsertFeishuSystemPrompt(["其他说明"]);

  assert.deepEqual(merged, ["其他说明", FEISHU_SYSTEM_PROMPT]);
  assert.deepEqual(upsertFeishuSystemPrompt([]), [FEISHU_SYSTEM_PROMPT]);
});

test("FEISHU_SYSTEM_PROMPT tells agents to call watch_feishu_followup by default after sending", () => {
  assert.match(FEISHU_SYSTEM_PROMPT, /通过 lark-cli 对外发出飞书消息后，默认调用 watch_feishu_followup/);
  assert.match(FEISHU_SYSTEM_PROMPT, /普通群外发后也自动跟进/);
  assert.match(FEISHU_SYSTEM_PROMPT, /防漏兜底/);
});


test("FollowupEngine falls back to polling botBacked follow-ups when the event stream is offline", async () => {
  const { dir, cleanup } = await tempDir();
  const wakes: Array<{ agentId: string; text: string }> = [];
  let listCalls = 0;

  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.followups = [
        followup({
          id: "f_bot_offline",
          chatId: "oc_bot_group",
          threadId: "",
          targetAgentId: "agent_bot_f",
          createdAt: NOW - 5 * MIN,
          botBacked: true,
          baselineMessageIds: ["om_base"],
        }),
      ];
    });

    const engine = new FollowupEngine({
      store,
      getSettings: async () => settings(),
      getClient: () =>
        ({
          whoami: async () => larkIdentity({ openId: "ou_me" }),
          listChatMessages: async () => {
            listCalls += 1;
            return [
              message({
                messageId: "om_offline_reply",
                chatId: "oc_bot_group",
                threadId: "",
                senderId: "ou_colleague",
                senderName: "同事",
                content: "事件流断线期间的回复",
              }),
            ];
          },
          listThreadMessages: async () => [],
        }) as unknown as LarkClient,
      wake: async (agentId, text) => {
        wakes.push({ agentId, text });
      },
      log: () => undefined,
      now: () => NOW,
      isBotEventsReady: () => false,
    });

    await engine.pollOnce({ force: true });

    assert.equal(listCalls, 1);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]?.agentId, "agent_bot_f");
    assert.match(wakes[0]?.text ?? "", /事件流断线期间的回复/);
  } finally {
    await cleanup();
  }
});

test("service.resync corrects stale botBacked follow-ups when the bot is not in the chat", async () => {
  const { dir, cleanup } = await tempDir();
  let checkCalls = 0;

  try {
    const stateFile = join(dir, "state.json");
    const store = new FeishuStore(stateFile, () => NOW);
    await store.load();
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.followups = [
        followup({
          id: "f_stale",
          chatId: "oc_no_bot",
          targetAgentId: "agent_stale",
          createdAt: NOW - 5 * MIN,
          botBacked: true,
          status: "active",
        }),
      ];
      draft.chatCache["oc_no_bot"] = {
        name: "没拉机器人的群",
        chatMode: "group",
        groupMessageType: "chat",
        cachedAt: NOW - 5 * MIN,
        botInChat: true,
        botCheckedAt: NOW - 5 * MIN,
      };
    });

    const service = new FeishuFollowupService({
      stateFile,
      spawnFn: stubSpawn(),
      getSettings: async () => settings(),
      getPaseo: () => null,
      createClient: () =>
        ({
          listChatMessages: async () => [],
          listThreadMessages: async () => [],
          getChatInfo: async () => ({ chatMode: "group", name: "没拉机器人的群", groupMessageType: "chat" }),
          checkBotInChat: async (chatId: string) => {
            checkCalls += 1;
            return chatId === "oc_no_bot"
              ? { inChat: false, chatName: "", reason: "机器人不在该群" }
              : { inChat: true, chatName: "在的群", reason: "" };
          },
        }) as unknown as LarkClient,
      log: () => undefined,
      now: () => NOW,
    });
    await service.load();
    await service.resync();

    const reread = new FeishuStore(stateFile, () => NOW);
    await reread.load();
    const snapshot = reread.snapshot();
    const corrected = snapshot.followups.find((item) => item.id === "f_stale");
    assert.equal(corrected?.botBacked, false);
    assert.equal(snapshot.chatCache["oc_no_bot"]?.botInChat, undefined);
    assert.equal(snapshot.chatCache["oc_no_bot"]?.name, "没拉机器人的群");
    assert.equal(checkCalls, 1);
    service.stop();
  } finally {
    await cleanup();
  }
});

test("DEFAULT_SETTINGS enables autoFollowGroupChat by default", () => {
  assert.equal(DEFAULT_SETTINGS.autoFollowGroupChat, true);
  assert.equal(feishuSettingsSchema.parse({}).autoFollowGroupChat, true);
});

test("FEISHU_SYSTEM_PROMPT defaults to watching, when unsure watch, and forbids skipping due to group size or history", () => {
  assert.match(FEISHU_SYSTEM_PROMPT, /默认挂监听，拿不准就挂/);
  assert.match(FEISHU_SYSTEM_PROMPT, /默认调用 watch_feishu_followup 建立跟进/);
  assert.match(FEISHU_SYSTEM_PROMPT, /明确把握.*纯粹是单向输出.*不需要对方任何后续回复/);
  assert.match(FEISHU_SYSTEM_PROMPT, /用户明确交代不用跟进/);
  assert.match(FEISHU_SYSTEM_PROMPT, /拿不准时一律先挂上/);
  assert.match(FEISHU_SYSTEM_PROMPT, /close_feishu_followup/);
  assert.match(FEISHU_SYSTEM_PROMPT, /群人数多、怕打扰或历史上曾关闭过该会话跟进/);
  assert.match(FEISHU_SYSTEM_PROMPT, /委派给子会话的指令中禁止挂监听/);
  assert.match(FEISHU_SYSTEM_PROMPT, /自定义机器人 Webhook/);
  assert.match(FEISHU_SYSTEM_PROMPT, /AI 分身身份/);
  assert.match(FEISHU_SYSTEM_PROMPT, /父级主控/);
  // Keep the prompt generic: no concrete business scenarios hard-coded.
  assert.doesNotMatch(FEISHU_SYSTEM_PROMPT, /日报|简报|告警|派活|催办|追进度/);
});
