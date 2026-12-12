import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { FeishuFollowupService, toAgentTarget } from "../server/service.ts";
import type { PaseoApiLike } from "../server/agent-waker.ts";
import { settings, tempDir } from "./helpers.ts";

const NOW = Date.UTC(2026, 0, 5, 3, 0, 0);

interface ListCall {
  filter?: Record<string, unknown>;
  sort?: unknown[];
  limit?: number;
}

function agentEntry(
  id: string,
  overrides: Record<string, unknown> = {},
  project: Record<string, unknown> = { projectName: "归档项目" },
): unknown {
  return {
    agent: {
      id,
      provider: "pi",
      cwd: "/Users/x/project",
      status: "closed",
      title: `会话 ${id}`,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-04T00:00:00.000Z",
      lastUserMessageAt: null,
      ...overrides,
    },
    project,
  };
}

function fakeApi(
  calls: ListCall[],
  entries: unknown[] | (() => unknown[]),
  fail = false,
): PaseoApiLike {
  return {
    agents: {
      list: async (options: { filter?: unknown; sort?: unknown; page?: { limit?: number } }) => {
        calls.push({
          filter: options.filter as Record<string, unknown>,
          sort: options.sort as unknown[],
          limit: options.page?.limit,
        });
        if (fail) throw new Error("daemon unavailable");
        return {
          requestId: "r1",
          entries: typeof entries === "function" ? entries() : entries,
          pageInfo: {
            nextCursor: null,
            prevCursor: null,
            hasMore: false,
            totalCount: (typeof entries === "function" ? 0 : entries.length) || 1,
          },
        };
      },
    },
  } as unknown as PaseoApiLike;
}

async function buildService(api: PaseoApiLike | null): Promise<{
  service: FeishuFollowupService;
  cleanup(): Promise<void>;
}> {
  const { dir, cleanup } = await tempDir();
  const service = new FeishuFollowupService({
    stateFile: join(dir, "state.json"),
    getSettings: async () => settings({}),
    getPaseo: () => api,
    log: () => undefined,
    now: () => NOW,
    createClient: () => ({}) as never,
  });
  await service.load();
  return { service, cleanup };
}

test("toAgentTarget reads the daemon entry into a pickable target", () => {
  const target = toAgentTarget(agentEntry("a1", { title: "  查证结算账户类型  " }));
  assert.deepEqual(target, {
    id: "a1",
    title: "查证结算账户类型",
    status: "closed",
    provider: "pi",
    projectName: "归档项目",
    workspaceName: "",
    cwd: "/Users/x/project",
    updatedAt: "2026-01-04T00:00:00.000Z",
  });
});

test("toAgentTarget prefers the last user message time", () => {
  const target = toAgentTarget(
    agentEntry("a1", { lastUserMessageAt: "2026-01-05T01:00:00.000Z" }),
  );
  assert.equal(target?.updatedAt, "2026-01-05T01:00:00.000Z");
});

test("toAgentTarget drops entries that cannot be picked", () => {
  assert.equal(toAgentTarget(null), null);
  assert.equal(toAgentTarget({}), null);
  assert.equal(toAgentTarget({ agent: {} }), null);
  assert.equal(toAgentTarget(agentEntry("a1", { archivedAt: "2026-01-01T00:00:00.000Z" })), null);
  assert.equal(toAgentTarget(agentEntry("a1", { internal: true })), null);
  assert.equal(toAgentTarget(agentEntry("a1", { background: true })), null);
});

test("list-agent-targets asks for every session, closed ones included", async () => {
  const calls: ListCall[] = [];
  const api = fakeApi(calls, [
    agentEntry("running-1", { status: "running", title: "正在跑" }),
    agentEntry("idle-1", { status: "idle", title: "空闲" }),
    agentEntry("closed-1", { status: "closed", title: "已结束的会话" }),
    agentEntry("archived-1", { archivedAt: "2026-01-01T00:00:00.000Z" }),
    agentEntry("helper-1", { background: true }),
    agentEntry("internal-1", { internal: true }),
  ]);
  const { service, cleanup } = await buildService(api);
  try {
    const result = await service.listAgentTargets();
    assert.deepEqual(
      result.targets.map((target) => target.id),
      ["running-1", "idle-1", "closed-1"],
    );
    assert.deepEqual(result.warnings, []);
    assert.equal(result.total, 6);
    assert.deepEqual(calls[0]?.filter, { includeArchived: false, includeBackground: false });
    assert.deepEqual(calls[0]?.sort, [{ key: "updated_at", direction: "desc" }]);
    assert.equal(calls[0]?.limit, 200);
  } finally {
    await cleanup();
  }
});

test("list-agent-targets honours and clamps the requested limit", async () => {
  const calls: ListCall[] = [];
  const { service, cleanup } = await buildService(fakeApi(calls, [agentEntry("a1")]));
  try {
    await service.listAgentTargets(40);
    await service.listAgentTargets(9000);
    await service.listAgentTargets(0);
    assert.deepEqual(
      calls.map((call) => call.limit),
      [40, 200, 1],
    );
  } finally {
    await cleanup();
  }
});

test("list-agent-targets degrades instead of throwing", async () => {
  const offline = await buildService(null);
  try {
    const result = await offline.service.listAgentTargets();
    assert.deepEqual(result.targets, []);
    assert.equal(result.total, 0);
    assert.equal(result.warnings.length, 1);
  } finally {
    await offline.cleanup();
  }

  const failing = await buildService(fakeApi([], [], true));
  try {
    const result = await failing.service.listAgentTargets();
    assert.deepEqual(result.targets, []);
    assert.deepEqual(result.warnings, ["读取 Paseo 会话列表失败"]);
  } finally {
    await failing.cleanup();
  }
});
