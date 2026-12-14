import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { FeishuFollowupService, toAgentTarget } from "../server/service.ts";
import type { PaseoApiLike } from "../server/agent-waker.ts";
import {
  settings,
  stubSpawn,
  tempDir,
} from "./helpers.ts";

const NOW = Date.UTC(2026, 0, 5, 3, 0, 0);

interface ListCall {
  filter?: Record<string, unknown>;
  sort?: unknown[];
  limit?: number;
  cursor?: string;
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
      labels: {},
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
  pages: unknown[] | (() => unknown[]) | unknown[][],
  fail = false,
): PaseoApiLike {
  const paged = Array.isArray(pages) && Array.isArray(pages[0]);
  return {
    agents: {
      list: async (options: {
        filter?: unknown;
        sort?: unknown;
        page?: { limit?: number; cursor?: string };
      }) => {
        const cursor = options.page?.cursor;
        calls.push({
          filter: options.filter as Record<string, unknown>,
          sort: options.sort as unknown[],
          limit: options.page?.limit,
          cursor,
        });
        if (fail) throw new Error("daemon unavailable");
        const pageIndex = cursor ? Number(cursor.replace("cursor-", "")) : 0;
        const entries = paged
          ? (pages as unknown[][])[pageIndex] ?? []
          : typeof pages === "function"
            ? pages()
            : (pages as unknown[]);
        const hasMore = paged && pageIndex + 1 < (pages as unknown[][]).length;
        return {
          requestId: "r1",
          entries,
          pageInfo: {
            nextCursor: hasMore ? `cursor-${pageIndex + 1}` : null,
            prevCursor: null,
            hasMore,
            totalCount: entries.length,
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
    spawnFn: stubSpawn(),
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
    parentAgentId: "",
  });
});

test("toAgentTarget prefers the last user message time", () => {
  const target = toAgentTarget(
    agentEntry("a1", { lastUserMessageAt: "2026-01-05T01:00:00.000Z" }),
  );
  assert.equal(target?.updatedAt, "2026-01-05T01:00:00.000Z");
});

test("toAgentTarget reports the session that opened this one", () => {
  const target = toAgentTarget(agentEntry("child", { labels: { "paseo.parent-agent-id": "parent" } }));
  assert.equal(target?.parentAgentId, "parent");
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
    assert.equal(result.total, 3);
    assert.equal(result.hiddenSubagents, 0);
    assert.deepEqual(calls[0]?.filter, { includeArchived: false, includeBackground: false });
    assert.deepEqual(calls[0]?.sort, [{ key: "updated_at", direction: "desc" }]);
    assert.equal(calls[0]?.limit, 200);
  } finally {
    await cleanup();
  }
});

test("list-agent-targets hides sessions opened by other sessions", async () => {
  const calls: ListCall[] = [];
  const api = fakeApi(calls, [
    agentEntry("main-1", { title: "主会话一" }),
    agentEntry("child-1", { labels: { "paseo.parent-agent-id": "main-1" } }),
    agentEntry("main-2", { title: "主会话二" }),
  ]);
  const { service, cleanup } = await buildService(api);
  try {
    const withoutSubagents = await service.listAgentTargets();
    assert.deepEqual(
      withoutSubagents.targets.map((target) => target.id),
      ["main-1", "main-2"],
    );
    assert.equal(withoutSubagents.hiddenSubagents, 1);
    assert.equal(withoutSubagents.total, 2);

    const withSubagents = await service.listAgentTargets({ includeSubagents: true });
    assert.deepEqual(
      withSubagents.targets.map((target) => target.id),
      ["main-1", "child-1", "main-2"],
    );
    assert.equal(withSubagents.hiddenSubagents, 0);
    assert.equal(withSubagents.total, 3);
  } finally {
    await cleanup();
  }
});

test("list-agent-targets walks past a full page of sub-agent sessions", async () => {
  const calls: ListCall[] = [];
  const api = fakeApi(calls, [
    [
      agentEntry("child-a", { labels: { "paseo.parent-agent-id": "main-1" } }),
      agentEntry("child-b", { labels: { "paseo.parent-agent-id": "main-1" } }),
    ],
    [agentEntry("main-1", { title: "第二页才出现的主会话" })],
  ]);
  const { service, cleanup } = await buildService(api);
  try {
    const result = await service.listAgentTargets();
    assert.deepEqual(
      result.targets.map((target) => target.id),
      ["main-1"],
    );
    assert.equal(result.hiddenSubagents, 2);
    assert.deepEqual(
      calls.map((call) => call.cursor),
      [undefined, "cursor-1"],
    );
  } finally {
    await cleanup();
  }
});

test("list-agent-targets honours the requested limit and never asks for oversize pages", async () => {
  const calls: ListCall[] = [];
  const entries = [
    agentEntry("a1"),
    agentEntry("a2"),
    agentEntry("a3"),
  ];
  const { service, cleanup } = await buildService(fakeApi(calls, entries));
  try {
    const limited = await service.listAgentTargets({ limit: 2 });
    assert.equal(limited.targets.length, 2);
    assert.equal(limited.total, 3);

    const everything = await service.listAgentTargets({ limit: 9000 });
    assert.equal(everything.targets.length, 3);

    const one = await service.listAgentTargets({ limit: 0 });
    assert.equal(one.targets.length, 1);

    // The daemon rejects pages over 200, so the service must never send one.
    assert.deepEqual(
      [...new Set(calls.map((call) => call.limit))],
      [200],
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
