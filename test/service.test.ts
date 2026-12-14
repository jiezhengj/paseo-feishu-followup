import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { FeishuFollowupService } from "../server/service.ts";
import type { PaseoApiLike } from "../server/agent-waker.ts";
import {
  settings,
  stubSpawn,
  tempDir,
} from "./helpers.ts";

const NOW = Date.UTC(2026, 0, 5, 3, 0, 0);

function fakePaseo(wakes: Array<{ agentId: string; text: string }>): PaseoApiLike {
  return {
    agents: {
      ref: (agentId: string) => ({
        send: async (text: string) => {
          wakes.push({ agentId, text });
          return {};
        },
      }),
    },
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "test-provider", available: true }] }),
    },
    workspaces: {
      ref: (workspaceId: string) => ({
        agents: {
          create: async () => ({ id: `agent-from-${workspaceId}` }),
        },
      }),
    },
  } as unknown as PaseoApiLike;
}

async function buildService(
  overrides: Partial<Parameters<typeof settings>[0]> = {},
): Promise<{ service: FeishuFollowupService; wakes: Array<{ agentId: string; text: string }>; cleanup(): Promise<void> }> {
  const { dir, cleanup } = await tempDir();
  const wakes: Array<{ agentId: string; text: string }> = [];
  const service = new FeishuFollowupService({
    stateFile: join(dir, "state.json"),
    spawnFn: stubSpawn(),
    getSettings: async () => settings(overrides),
    getPaseo: () => fakePaseo(wakes),
    log: () => undefined,
    now: () => NOW,
  });
  await service.load();
  await service.store.update((draft) => {
    draft.inboxItems.push({
      messageId: "om_1",
      chatId: "oc_1",
      chatType: "p2p",
      chatName: "直接消息",
      senderId: "ou_peer",
      senderName: "对方",
      content: "帮我看一下这个需求",
      seenAt: NOW - 60_000,
      priority: "high",
      status: "new",
      isMention: false,
      appLink: "",
      dispatchedAt: null,
      dispatchedAgentId: "",
      triagedAt: null,
      threadId: "",
      createTime: "",
    });
  });
  return { service, wakes, cleanup };
}

test("manual triage accepts an agent id chosen in the UI", async () => {
  const { service, wakes, cleanup } = await buildService();
  try {
    const result = await service.runTriage({ agentId: "agent-picked" });
    assert.equal(result.ok, true);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]?.agentId, "agent-picked");
    assert.match(wakes[0]?.text ?? "", /帮我看一下这个需求/);
  } finally {
    await cleanup();
  }
});

test("manual triage accepts a workspace id chosen in the UI", async () => {
  const { service, cleanup } = await buildService();
  try {
    const result = await service.runTriage({ workspaceId: "ws-1" });
    assert.equal(result.ok, true);
    assert.match(result.message, /agent-from-ws-1/);
  } finally {
    await cleanup();
  }
});

test("manual triage without any target asks the UI to pick one", async () => {
  const { service, wakes, cleanup } = await buildService();
  try {
    const result = await service.runTriage({});
    assert.equal(result.ok, false);
    assert.match(result.message, /挑一个/);
    assert.equal(wakes.length, 0);
  } finally {
    await cleanup();
  }
});

test("restoring a dispatched item clears the dispatch mark", async () => {
  const { service, cleanup } = await buildService();
  try {
    await service.store.update((draft) => {
      const item = draft.inboxItems[0];
      if (item) {
        item.dispatchedAt = NOW;
        item.dispatchedAgentId = "agent-1";
      }
    });
    const result = await service.markInboxItem("om_1", "new");
    assert.equal(result.ok, true);
    const item = service.snapshot().inboxItems[0];
    assert.equal(item?.status, "new");
    assert.equal(item?.dispatchedAt, null);
    assert.equal(item?.dispatchedAgentId, "");
  } finally {
    await cleanup();
  }
});

test("state exposes whether follow-up and inbox polling are enabled", async () => {
  const { service, cleanup } = await buildService({ followupEnabled: false, inboxEnabled: false });
  try {
    const state = await service.state();
    assert.equal(state.followupEnabled, false);
    assert.equal(state.inboxEnabled, false);
  } finally {
    await cleanup();
  }
});
