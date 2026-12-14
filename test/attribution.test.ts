import assert from "node:assert/strict";
import test from "node:test";
import {
  bindingsForAgent,
  computeComposerBadge,
  computeWorkspaceBadge,
  followupsForAgent,
  linkForChat,
} from "../shared/attribution.ts";
import type { PublicFollowup, PublicGroupBinding, PublicState } from "../shared/contracts.ts";

const NOW = 5_000_000_000;

function followup(overrides: Partial<PublicFollowup> = {}): PublicFollowup {
  return {
    id: "followup_1",
    label: "等待回复",
    chatId: "oc_chat",
    chatName: "项目群",
    chatType: "group",
    threadId: "",
    targetAgentId: "agent_a",
    targetWorkspaceId: "",
    targetSource: "caller",
    createdAt: NOW - 10_000,
    updatedAt: NOW - 1_000,
    lastReplyAt: null,
    replyCount: 0,
    status: "active",
    timeoutNotifiedAt: null,
    closedAt: null,
    botBacked: false,
    ...overrides,
  };
}

function binding(overrides: Partial<PublicGroupBinding> = {}): PublicGroupBinding {
  return {
    id: "binding_1",
    chatId: "oc_group",
    chatName: "项目群",
    targetAgentId: "agent_a",
    enabled: true,
    triggerOnMention: true,
    triggerOnAllMessages: false,
    replyMode: "draft_only",
    createdAt: NOW - 10_000,
    updatedAt: NOW - 1_000,
    lastTriggeredAt: null,
    triggerCount: 0,
    ...overrides,
  };
}

function state(overrides: Partial<PublicState> = {}): PublicState {
  return {
    followups: [],
    inboxItems: [],
    connection: {
      status: "ready",
      kind: "ok",
      message: "",
      details: [],
      userName: "我",
      openId: "ou_me",
      profile: "",
      brand: "feishu",
      checkedAt: NOW,
    },
    counts: { activeFollowups: 0, newInbox: 0, newBadgeInbox: 0, totalInbox: 0 },
    followupScanAt: 0,
    inboxScanAt: 0,
    followupEnabled: true,
    inboxEnabled: true,
    mutedChats: [],
    groupBindings: [],
    quietHours: { enabled: false, active: false, start: "22:00", end: "09:00" },
    apiMetrics: {
      date: "2026-01-01",
      todayTotal: 0,
      bySource: { inbox: 0, followup: 0, manual: 0, other: 0 },
      byMethod: { search: 0, mget: 0, listChat: 0, listThread: 0, chatInfo: 0, botCheck: 0 },
      lastQuotaErrorAt: null,
      recentDays: [],
    },
    botEvents: { status: "idle", message: "", eventsReceived: 0, lastEventAt: null },
    ...overrides,
  };
}

test("workspace badges count active follow-ups and enabled bindings, and hide at zero", () => {
  assert.equal(
    computeWorkspaceBadge(state(), { workspaceId: "ws_1", agentIds: ["agent_a"] }),
    null,
  );

  const one = computeWorkspaceBadge(
    state({ followups: [followup({ targetWorkspaceId: "ws_1" })] }),
    { workspaceId: "ws_1", agentIds: [] },
  );
  assert.equal(one?.total, 1);
  assert.equal(one?.label, "飞书");
  assert.equal(one?.tone, "success");

  const two = computeWorkspaceBadge(
    state({
      followups: [
        followup({ id: "f1", targetAgentId: "agent_a" }),
        followup({ id: "f2", targetAgentId: "agent_a" }),
      ],
    }),
    { workspaceId: "ws_1", agentIds: ["agent_a"] },
  );
  assert.equal(two?.label, "飞书 2");

  const bindingsOnly = computeWorkspaceBadge(
    state({ groupBindings: [binding(), binding({ id: "b2", chatId: "oc_two" })] }),
    { workspaceId: "ws_1", agentIds: ["agent_a"] },
  );
  assert.equal(bindingsOnly?.label, "群绑 2");

  const mixed = computeWorkspaceBadge(
    state({
      followups: [followup({ targetAgentId: "agent_a" })],
      groupBindings: [binding()],
    }),
    { workspaceId: "ws_1", agentIds: ["agent_a"] },
  );
  assert.equal(mixed?.label, "飞书 2");
  assert.equal(mixed?.followupCount, 1);
  assert.equal(mixed?.bindingCount, 1);
});

test("workspace badges ignore closed follow-ups, disabled bindings and other workspaces", () => {
  const badge = computeWorkspaceBadge(
    state({
      followups: [
        followup({ id: "closed", status: "closed", targetWorkspaceId: "ws_1" }),
        followup({ id: "other", targetWorkspaceId: "ws_2", targetAgentId: "agent_b" }),
      ],
      groupBindings: [binding({ enabled: false })],
    }),
    { workspaceId: "ws_1", agentIds: ["agent_a"] },
  );
  assert.equal(badge, null);
});

test("timeouts and connection errors switch the workspace badge to warning", () => {
  const timedOut = computeWorkspaceBadge(
    state({
      followups: [
        followup({ targetWorkspaceId: "ws_1" }),
        followup({ id: "late", status: "timed_out", targetWorkspaceId: "ws_1" }),
      ],
    }),
    { workspaceId: "ws_1", agentIds: [] },
  );
  assert.equal(timedOut?.tone, "warning");
  assert.equal(timedOut?.total, 1);

  const broken = computeWorkspaceBadge(
    state({
      connection: {
        status: "error",
        kind: "auth",
        message: "需要重新登录",
        details: [],
        userName: "",
        openId: "",
        profile: "",
        brand: "",
        checkedAt: NOW,
      },
      groupBindings: [binding()],
    }),
    { workspaceId: "ws_1", agentIds: ["agent_a"] },
  );
  assert.equal(broken?.tone, "warning");
});

test("composer badges separate follow-ups from bindings", () => {
  assert.equal(computeComposerBadge(state(), "agent_a"), null);

  const single = computeComposerBadge(
    state({ followups: [followup({ targetAgentId: "agent_a" })] }),
    "agent_a",
  );
  assert.equal(single?.label, "飞书跟进");

  const two = computeComposerBadge(
    state({
      followups: [
        followup({ id: "f1", targetAgentId: "agent_a" }),
        followup({ id: "f2", targetAgentId: "agent_a" }),
      ],
    }),
    "agent_a",
  );
  assert.equal(two?.label, "飞书跟进 · 2");

  const bound = computeComposerBadge(
    state({ groupBindings: [binding({ targetAgentId: "agent_a" })] }),
    "agent_a",
  );
  assert.equal(bound?.label, "群绑定");

  const mixed = computeComposerBadge(
    state({
      followups: [followup({ targetAgentId: "agent_a" })],
      groupBindings: [binding({ targetAgentId: "agent_a" })],
    }),
    "agent_a",
  );
  assert.equal(mixed?.label, "飞书跟进 · 2");
});

test("popover helpers return this conversation's items, newest first", () => {
  const older = followup({ id: "older", updatedAt: NOW - 5_000, targetAgentId: "agent_a" });
  const newer = followup({ id: "newer", updatedAt: NOW - 1_000, targetAgentId: "agent_a" });
  const other = followup({ id: "other", targetAgentId: "agent_b" });
  const list = state({ followups: [older, other, newer] });
  assert.deepEqual(
    followupsForAgent(list, "agent_a").map((item) => item.id),
    ["newer", "older"],
  );
  assert.deepEqual(followupsForAgent(list, "agent_b").map((item) => item.id), ["other"]);

  const bound = state({
    groupBindings: [
      binding({ id: "b_old", updatedAt: NOW - 9_000 }),
      binding({ id: "b_new", chatId: "oc_new", updatedAt: NOW - 500 }),
      binding({ id: "b_off", enabled: false }),
      binding({ id: "b_other", targetAgentId: "agent_b" }),
    ],
  });
  assert.deepEqual(
    bindingsForAgent(bound, "agent_a").map((item) => item.id),
    ["b_new", "b_old"],
  );
});

test("linkForChat returns the newest known link and an empty string otherwise", () => {
  const links = state({
    inboxItems: [
      {
        messageId: "m1",
        chatId: "oc_chat",
        chatType: "group",
        chatName: "项目群",
        senderId: "ou_peer",
        senderName: "同事",
        content: "旧消息",
        seenAt: NOW - 9_000,
        priority: "medium",
        status: "new",
        isMention: true,
        appLink: "https://example.com/old",
        dispatchedAt: null,
        dispatchedAgentId: "",
        triagedAt: null,
      },
      {
        messageId: "m2",
        chatId: "oc_chat",
        chatType: "group",
        chatName: "项目群",
        senderId: "ou_peer",
        senderName: "同事",
        content: "新消息",
        seenAt: NOW - 1_000,
        priority: "medium",
        status: "new",
        isMention: true,
        appLink: "https://example.com/new",
        dispatchedAt: null,
        dispatchedAgentId: "",
        triagedAt: null,
      },
    ],
  });
  assert.equal(linkForChat(links, "oc_chat"), "https://example.com/new");
  assert.equal(linkForChat(links, "oc_missing"), "");
});
