import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { createLarkClient, LarkCliError } from "../server/lark-client.ts";
import type { LarkClient, LarkRunner } from "../server/lark-client.ts";
import { LarkCommandError } from "../server/lark-command.ts";
import { FeishuFollowupService } from "../server/service.ts";
import type { FeishuSettingsValues } from "../shared/settings.ts";
import {
  larkIdentity,
  settings,
  stubSpawn,
  tempDir,
} from "./helpers.ts";

const NOW = 20_000_000_000;

/**
 * Runs `testConnection` against a fake client, never against the real lark-cli.
 * A partial client is enough: only `whoami` and `autoIdentity` are reached here.
 */
async function connectionFixture(
  client: Partial<LarkClient>,
  overrides: Partial<FeishuSettingsValues> = {},
): Promise<{
  service: FeishuFollowupService;
  cleanup(): Promise<void>;
}> {
  const { dir, cleanup } = await tempDir();
  const service = new FeishuFollowupService({
    stateFile: join(dir, "state.json"),
    spawnFn: stubSpawn(),
    getSettings: async () => settings(overrides),
    getPaseo: () => null,
    log: () => undefined,
    now: () => NOW,
    createClient: () => client as LarkClient,
  });
  await service.load();
  return { service, cleanup };
}

test("a usable user identity keeps the old message and no details", async () => {
  const { service, cleanup } = await connectionFixture({
    whoami: async () => larkIdentity({ profile: "team-a", userName: "我", openId: "ou_me" }),
  });
  try {
    const result = await service.testConnection();
    assert.equal(result.ok, true);
    assert.equal(result.kind, "ok");
    assert.match(result.message, /已连接，以用户身份读取/);
    assert.deepEqual(result.details, []);
  } finally {
    await cleanup();
  }
});

test("a user identity without a token explains the profile and the fix", async () => {
  const { service, cleanup } = await connectionFixture(
    {
      whoami: async () =>
        larkIdentity({
          profile: "team-a",
          identity: "user",
          available: false,
          tokenStatus: "missing",
          message: "User identity: missing (no token in keychain)",
        }),
    },
    { larkProfile: "team-a" },
  );
  try {
    const result = await service.testConnection();
    assert.equal(result.ok, false);
    assert.equal(result.kind, "auth");
    assert.match(result.message, /team-a/);
    const details = result.details.join("\n");
    assert.match(details, /whoami/);
    assert.match(details, /修复：lark-cli --profile team-a auth login/);
    assert.match(details, /User identity: missing/);
  } finally {
    await cleanup();
  }
});

test("an empty profile says the CLI default profile is in use", async () => {
  const { service, cleanup } = await connectionFixture(
    {
      whoami: async () =>
        larkIdentity({ profile: "default", identity: "user", available: false, tokenStatus: "missing" }),
    },
    { larkProfile: "" },
  );
  try {
    const result = await service.testConnection();
    assert.equal(result.ok, false);
    assert.ok(
      result.details.some((line) => line.includes("留空配置名时使用的是 CLI 默认 profile")),
      `details: ${result.details.join(" | ")}`,
    );
    assert.ok(
      result.details.some((line) => line.includes("auth login")),
      `details: ${result.details.join(" | ")}`,
    );
  } finally {
    await cleanup();
  }
});

test("a failing whoami keeps the command, the error and the default identity probe", async () => {
  const { service, cleanup } = await connectionFixture(
    {
      whoami: async () => {
        throw new Error("lark-cli failed: exit 2");
      },
      autoIdentity: async () => larkIdentity({ identity: "bot", available: true, tokenStatus: "ready" }),
    },
    { larkProfile: "team-a" },
  );
  try {
    const result = await service.testConnection();
    assert.equal(result.ok, false);
    assert.equal(result.kind, "other");
    assert.equal(result.message, "调用 lark-cli 失败");
    const details = result.details.join("\n");
    assert.match(details, /lark-cli --profile team-a --as user whoami --json/);
    assert.match(details, /exit 2/);
    assert.match(details, /CLI 默认身份：bot（可用，令牌状态 ready）/);
  } finally {
    await cleanup();
  }
});

test("a failing default identity probe still returns the connection result", async () => {
  const { service, cleanup } = await connectionFixture({
    whoami: async () => {
      throw new Error("whoami exploded");
    },
    autoIdentity: async () => {
      throw new Error("probe exploded");
    },
  });
  try {
    const result = await service.testConnection();
    assert.equal(result.ok, false);
    assert.equal(result.message, "调用 lark-cli 失败");
    assert.ok(
      result.details.some((line) => line.includes("无法探测 CLI 默认身份：probe exploded")),
      `details: ${result.details.join(" | ")}`,
    );
  } finally {
    await cleanup();
  }
});

test("a missing binary is a path problem, not a login problem", async () => {
  const { service, cleanup } = await connectionFixture(
    {
      whoami: async () => {
        throw new LarkCliError(
          "找不到可执行的 lark-cli（尝试运行 lark-cli，ENOENT）：spawn lark-cli ENOENT",
          "spawn",
        );
      },
    },
    { larkProfile: "team-a" },
  );
  try {
    const result = await service.testConnection();
    assert.equal(result.ok, false);
    assert.equal(result.kind, "spawn");
    assert.equal(result.message, "找不到可执行的 lark-cli");
    assert.equal(result.details[0], "当前设置：lark-cli（profile：team-a）");
    assert.match(result.details[1] ?? "", /原始错误：找不到可执行的 lark-cli/);
    // The hint is platform specific: Windows points at the .cmd shim, others at `which lark-cli`.
    if (process.platform === "win32") {
      assert.match(result.details[2] ?? "", /Windows 上 npm 全局安装只有 lark-cli\.cmd/);
      assert.match(result.details[2] ?? "", /where lark-cli/);
    } else {
      assert.match(result.details[2] ?? "", /which lark-cli/);
      assert.doesNotMatch(result.details[2] ?? "", /where lark-cli/);
    }

    const state = await service.state();
    assert.equal(state.connection.kind, "spawn");
    assert.equal(state.connection.message, "找不到可执行的 lark-cli");
  } finally {
    await cleanup();
  }
});

test("an unresolvable Windows shim is also reported as a path problem", async () => {
  const { service, cleanup } = await connectionFixture({
    whoami: async () => {
      throw new LarkCommandError(
        "无法从 lark-cli.cmd 解析出 JS 入口，请把「lark-cli 路径」改成 lark-cli.exe 或该 .cmd 的完整路径",
        "unresolvable_shim",
      );
    },
  });
  try {
    const result = await service.testConnection();
    assert.equal(result.kind, "spawn");
    assert.equal(result.details[0], "当前设置：lark-cli（使用 CLI 默认 profile）");
    assert.match(result.details[1] ?? "", /解析出 JS 入口/);
    assert.match(result.details[2] ?? "", process.platform === "win32" ? /where lark-cli/ : /which lark-cli/);
  } finally {
    await cleanup();
  }
});

test("a spawn error text alone is enough to classify a failure as spawn", async () => {
  const { service, cleanup } = await connectionFixture({
    whoami: async () => {
      throw new Error("lark-cli failed: spawn lark-cli ENOENT");
    },
  });
  try {
    const result = await service.testConnection();
    assert.equal(result.kind, "spawn");
    assert.equal(result.message, "找不到可执行的 lark-cli");
  } finally {
    await cleanup();
  }
});

function fakeRunner(payload: unknown, calls: Array<readonly string[]> = []): LarkRunner {
  return async (_command, args) => {
    calls.push(args);
    return { stdout: JSON.stringify(payload), stderr: "" };
  };
}

test("autoIdentity runs whoami without --as", async () => {
  const calls: Array<readonly string[]> = [];
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "team-a",
    runner: fakeRunner(
      {
        ok: true,
        data: {
          profile: "team-a",
          identity: "bot",
          available: true,
          tokenStatus: "ready",
          message: "Bot identity: ready",
        },
      },
      calls,
    ),
  });

  const identity = await client.autoIdentity();
  assert.equal(identity.identity, "bot");
  assert.equal(identity.available, true);
  assert.equal(identity.message, "Bot identity: ready");
  assert.deepEqual(calls[0], ["--profile", "team-a", "whoami", "--json"]);
  assert.equal(calls[0]?.includes("--as"), false);
});
