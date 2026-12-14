import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  FeishuFollowupService,
  toTriageProfile,
  toTriageProvider,
} from "../server/service.ts";
import type { PaseoApiLike } from "../server/agent-waker.ts";
import type { LarkClient } from "../server/lark-client.ts";
import {
  settings,
  stubSpawn,
  tempDir,
} from "./helpers.ts";

const NOW = Date.UTC(2026, 0, 5, 3, 0, 0);

interface CreateCall {
  workspaceId: string;
  options: Record<string, unknown>;
}

interface FakeApiOptions {
  profiles?: unknown[];
  providers?: unknown[];
  workspaces?: string[];
  configError?: boolean;
  snapshotError?: boolean;
}

function fakeApi(calls: CreateCall[], wakes: string[], options: FakeApiOptions = {}): PaseoApiLike {
  return {
    agents: {
      ref: (agentId: string) => ({
        send: async (text: string) => {
          wakes.push(`${agentId}:${text.slice(0, 20)}`);
          return {};
        },
      }),
      create: async (input: { cwd?: string }) => ({
        id: `agent-dir-${input.cwd ?? "cwd"}`,
      }),
    },
    config: {
      get: async () => {
        if (options.configError) throw new Error("config unavailable");
        return { requestId: "r1", config: { agentProfiles: options.profiles ?? [] } };
      },
    },
    providers: {
      listAvailable: async () => ({
        providers: [{ provider: "fallback-provider", available: true }],
      }),
      snapshot: async () => {
        if (options.snapshotError) throw new Error("snapshot unavailable");
        return { entries: options.providers ?? [] };
      },
    },
    workspaces: {
      list: async () => ({
        requestId: "r2",
        entries: (options.workspaces ?? ["ws-first"]).map((id) => ({ id })),
        pageInfo: {},
      }),
      ref: (workspaceId: string) => ({
        agents: {
          create: async (input: { config: Record<string, unknown>; title?: string }) => {
            calls.push({ workspaceId, options: input });
            return { id: `agent-new-${workspaceId}` };
          },
        },
      }),
    },
  } as unknown as PaseoApiLike;
}

/** Dispatch baselines read the conversation history; tests must never run lark-cli. */
const offlineClient = {
  listChatMessages: async () => [],
  listThreadMessages: async () => [],
} as unknown as LarkClient;

async function buildService(
  overrides: Partial<Parameters<typeof settings>[0]> = {},
  apiOptions: FakeApiOptions = {},
): Promise<{
  service: FeishuFollowupService;
  calls: CreateCall[];
  wakes: string[];
  cleanup(): Promise<void>;
}> {
  const { dir, cleanup } = await tempDir();
  const calls: CreateCall[] = [];
  const wakes: string[] = [];
  const service = new FeishuFollowupService({
    stateFile: join(dir, "state.json"),
    spawnFn: stubSpawn(),
    getSettings: async () => settings(overrides),
    getPaseo: () => fakeApi(calls, wakes, apiOptions),
    log: () => undefined,
    now: () => NOW,
    createClient: () => offlineClient,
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
  return { service, calls, wakes, cleanup };
}

test("profile normalization tolerates partial and hostile shapes", () => {
  assert.equal(toTriageProfile(null), null);
  assert.equal(toTriageProfile("x"), null);
  assert.equal(toTriageProfile({ name: "no id" }), null);
  assert.deepEqual(toTriageProfile({ id: "p1" }), {
    id: "p1",
    name: "p1",
    provider: "",
    model: "",
    modeId: "",
    thinkingOptionId: "",
    systemPrompt: "",
    notes: "",
  });
  assert.equal(
    toTriageProfile({ id: "p2", name: "便宜模型", provider: "pi", model: "small" })?.model,
    "small",
  );

  assert.equal(toTriageProvider(null), null);
  assert.equal(toTriageProvider({ enabled: false, provider: "pi" }), null);
  assert.equal(toTriageProvider({ label: "no provider" }), null);
  assert.deepEqual(toTriageProvider({ provider: "pi", models: [null, { label: "no id" }] }), {
    provider: "pi",
    label: "pi",
    models: [],
  });
  assert.deepEqual(
    toTriageProvider({
      provider: "codex",
      label: "Codex",
      models: [{ id: "mini", label: "Mini", isDefault: true }, { id: "big" }],
    }),
    {
      provider: "codex",
      label: "Codex",
      models: [
        { id: "mini", label: "Mini", isDefault: true },
        { id: "big", label: "big", isDefault: false },
      ],
    },
  );
});

test("list-triage-options reads profiles and models from the daemon", async () => {
  const { service, cleanup } = await buildService(
    {},
    {
      profiles: [
        { id: "p1", name: "省钱模板", provider: "pi", model: "small", notes: "便宜" },
        { name: "chaos" },
      ],
      providers: [
        { provider: "pi", label: "Pi", models: [{ id: "small", label: "Small" }] },
        { provider: "codex", enabled: false, models: [{ id: "x" }] },
      ],
    },
  );
  try {
    const options = await service.listTriageOptions();
    assert.equal(options.profiles.length, 1);
    assert.equal(options.profiles[0]?.name, "省钱模板");
    assert.equal(options.profiles[0]?.notes, "便宜");
    assert.equal(options.providers.length, 1);
    assert.deepEqual(options.providers[0]?.models, [
      { id: "small", label: "Small", isDefault: false },
    ]);
    assert.deepEqual(options.warnings, []);
  } finally {
    await cleanup();
  }
});

test("list-triage-options degrades to warnings when the daemon shape is missing", async () => {
  const { service, cleanup } = await buildService(
    {},
    { configError: true, snapshotError: true },
  );
  try {
    const options = await service.listTriageOptions();
    assert.deepEqual(options.profiles, []);
    assert.deepEqual(options.providers, []);
    assert.equal(options.warnings.length, 2);
  } finally {
    await cleanup();
  }
});

test("triage by profile passes provider, model, mode and prompt through", async () => {
  const { service, calls, cleanup } = await buildService(
    {},
    {
      profiles: [
        {
          id: "p1",
          name: "省钱模板",
          provider: "pi",
          model: "small",
          modeId: "mode-fast",
          thinkingOptionId: "low",
          systemPrompt: "只整理待办",
        },
      ],
    },
  );
  try {
    const result = await service.runTriage({ profileId: "p1" });
    assert.equal(result.ok, true, result.message);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.workspaceId, "ws-first");
    const options = calls[0]?.options as {
      config: Record<string, unknown>;
      title?: string;
      prompt?: string;
    };
    assert.equal(options.config.provider, "pi");
    assert.equal(options.config.model, "small");
    assert.equal(options.config.modeId, "mode-fast");
    assert.equal(options.config.thinkingOptionId, "low");
    assert.equal(options.config.systemPrompt, "只整理待办");
    assert.match(options.title ?? "", /省钱模板/);
    assert.match(options.prompt ?? "", /帮我看一下这个需求/);
    assert.match(result.message, /模板 省钱模板/);
  } finally {
    await cleanup();
  }
});

test("triage by explicit provider and model passes only what was chosen", async () => {
  const { service, calls, cleanup } = await buildService();
  try {
    const result = await service.runTriage({
      provider: "codex",
      model: "mini",
      workspaceId: "ws-explicit",
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(calls[0]?.workspaceId, "ws-explicit");
    const options = calls[0]?.options as { config: Record<string, unknown> };
    assert.deepEqual(options.config, { provider: "codex", model: "mini" });
    assert.match(result.message, /codex \/ mini/);
  } finally {
    await cleanup();
  }
});

test("settings choose the triage profile and workspace when nothing explicit is passed", async () => {
  const { service, calls, cleanup } = await buildService(
    { triageProfileId: "p1", inboxAutoTriageWorkspaceId: "ws-settings" },
    { profiles: [{ id: "p1", name: "省钱模板", provider: "pi", model: "small" }] },
  );
  try {
    const result = await service.runTriage({});
    assert.equal(result.ok, true, result.message);
    assert.equal(calls[0]?.workspaceId, "ws-settings");
    assert.equal((calls[0]?.options as { config: Record<string, unknown> }).config.model, "small");
  } finally {
    await cleanup();
  }
});

test("triage rejects an unknown profile without creating anything", async () => {
  const { service, calls, wakes, cleanup } = await buildService();
  try {
    const result = await service.runTriage({ profileId: "missing" });
    assert.equal(result.ok, false);
    assert.match(result.message, /找不到智能体模板 missing/);
    assert.equal(calls.length, 0);
    assert.equal(wakes.length, 0);
  } finally {
    await cleanup();
  }
});

test("triage without any target asks the user to pick one", async () => {
  const { service, calls, cleanup } = await buildService();
  try {
    const result = await service.runTriage({});
    assert.equal(result.ok, false);
    assert.match(result.message, /还没有选择待办梳理/);
    assert.equal(calls.length, 0);
  } finally {
    await cleanup();
  }
});

test("triage to an existing agent ignores profile and model settings", async () => {
  const { service, calls, wakes, cleanup } = await buildService({
    triageProfileId: "p1",
    triageProvider: "pi",
    triageModel: "small",
  });
  try {
    const result = await service.runTriage({ agentId: "agent-picked" });
    assert.equal(result.ok, true, result.message);
    assert.equal(wakes.length, 1);
    assert.match(wakes[0] ?? "", /^agent-picked:/);
    assert.equal(calls.length, 0);
  } finally {
    await cleanup();
  }
});

test("dispatching new agents stays tied to the chosen workspace, not triage settings", async () => {
  const { service, calls, cleanup } = await buildService({
    triageProfileId: "p1",
    inboxAutoTriageWorkspaceId: "ws-settings",
  });
  try {
    const result = await service.dispatchToNewAgent(["om_1"], "ws-dispatch", "");
    assert.equal(result.ok, true, result.message);
    assert.equal(calls[0]?.workspaceId, "ws-dispatch");
    const options = calls[0]?.options as { config: Record<string, unknown> };
    assert.equal(options.config.model, undefined);
    assert.equal(options.config.systemPrompt, undefined);
  } finally {
    await cleanup();
  }
});

test("temporary provider and model override saved profile and target agent settings", async () => {
  const { service, calls, wakes, cleanup } = await buildService(
    {
      triageProfileId: "p1",
      inboxAutoTriageTargetAgentId: "agent-saved",
    },
    {
      profiles: [{ id: "p1", name: "省钱模板", provider: "pi", model: "small" }],
    },
  );
  try {
    const result = await service.runTriage({
      provider: "codex",
      model: "today-special",
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(wakes.length, 0);
    assert.equal(calls.length, 1);
    const options = calls[0]?.options as { config: Record<string, unknown> };
    assert.deepEqual(options.config, { provider: "codex", model: "today-special" });
  } finally {
    await cleanup();
  }
});
