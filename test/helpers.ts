import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "../shared/settings.ts";
import type { FeishuSettingsValues } from "../shared/settings.ts";
import type { LarkIdentity } from "../server/lark-client.ts";
import type { FeishuFollowup, RawLarkMessage } from "../shared/types.ts";

export function settings(overrides: Partial<FeishuSettingsValues> = {}): FeishuSettingsValues {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

/** A complete `whoami` identity; tests override only the fields they care about. */
export function larkIdentity(overrides: Partial<LarkIdentity> = {}): LarkIdentity {
  return {
    profile: "",
    appId: "",
    brand: "feishu",
    identity: "user",
    tokenStatus: "ready",
    userName: "",
    openId: "",
    available: true,
    identitySource: "",
    defaultAs: "",
    message: "",
    hint: "",
    profileSource: "",
    ...overrides,
  };
}

export function message(overrides: Partial<RawLarkMessage> = {}): RawLarkMessage {
  return {
    messageId: "om_default",
    chatId: "oc_chat",
    chatType: "group",
    chatName: "项目群",
    senderId: "ou_sender",
    senderName: "同事",
    senderType: "user",
    isBot: false,
    content: "收到，稍后处理",
    msgType: "text",
    createTime: "2026-01-01 10:00",
    threadId: "omt_thread",
    deleted: false,
    appLink: "https://example.com/message/om_default",
    ...overrides,
  };
}

export function followup(overrides: Partial<FeishuFollowup> = {}): FeishuFollowup {
  return {
    id: "followup_1",
    label: "等待回复",
    chatId: "oc_chat",
    chatName: "项目群",
    chatType: "group",
    threadId: "omt_thread",
    baselineMessageIds: ["om_baseline"],
    seenMessageIds: [],
    targetAgentId: "agent_target",
    targetWorkspaceId: "",
    targetSource: "caller",
    createdAt: 1_000_000,
    updatedAt: 1_000_000,
    lastReplyAt: null,
    replyCount: 0,
    status: "active",
    timeoutNotifiedAt: null,
    closedAt: null,
    ...overrides,
  };
}

export async function tempDir(prefix = "paseo-feishu-test-"): Promise<{
  dir: string;
  cleanup(): Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

/**
 * A `spawn` stand-in for tests: returns an inert child that immediately
 * announces readiness, so the bot event engine never launches a real
 * `lark-cli event consume` subprocess from a unit test.
 */
export function stubSpawn(): typeof spawn {
  const fn = () => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      stdin: PassThrough;
      kill: (signal?: string) => boolean;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => true;
    queueMicrotask(() => child.stderr.write("[event] ready\n"));
    return child;
  };
  return fn as unknown as typeof spawn;
}
