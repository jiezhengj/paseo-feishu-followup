import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  FeishuStore,
  createEmptyState,
  pruneInboxItems,
  pruneSeenMessageIds,
  resolveStateFile,
} from "../server/store.ts";
import type { InboxItem } from "../shared/types.ts";
import { message, tempDir } from "./helpers.ts";

function inboxItem(id: string, seenAt: number): InboxItem {
  const base = {
    messageId: id,
    chatId: "oc_chat",
    chatType: "group" as const,
    chatName: "项目群",
    threadId: "",
    senderId: "ou_1",
    senderName: "同事",
    content: "hi",
    createTime: "2026-01-01 10:00",
    seenAt,
    priority: "medium" as const,
    status: "new" as const,
    isMention: true,
    appLink: "",
    dispatchedAt: null,
    dispatchedAgentId: "",
    triagedAt: null,
  };
  return base;
}

test("resolveStateFile honors PASEO_HOME", () => {
  const file = resolveStateFile({ PASEO_HOME: "/tmp/paseo-home" } as NodeJS.ProcessEnv);
  assert.equal(file, join("/tmp/paseo-home", "plugin-data", "paseo-feishu-followup", "state.json"));
});

test("createEmptyState starts clean at version 1", () => {
  const state = createEmptyState();
  assert.equal(state.version, 1);
  assert.deepEqual(state.followups, []);
  assert.deepEqual(state.inboxItems, []);
  assert.deepEqual(state.cursors, {});
  assert.equal(state.meta.myOpenId, "");
});

test("load returns empty state for a missing file", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "nested", "state.json"));
    const state = await store.load();
    assert.deepEqual(state.followups, []);
  } finally {
    await cleanup();
  }
});

test("load tolerates corrupt JSON", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const file = join(dir, "state.json");
    const store = new FeishuStore(file);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
    });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, "{not json", "utf8");
    const reloaded = new FeishuStore(file);
    const state = await reloaded.load();
    assert.deepEqual(state.followups, []);
    assert.equal(state.meta.myOpenId, "");
  } finally {
    await cleanup();
  }
});

test("update persists atomically and keeps a single file", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const file = join(dir, "state.json");
    const store = new FeishuStore(file, () => 1234);
    await store.update((draft) => {
      draft.meta.myOpenId = "ou_me";
      draft.meta.myName = "张三";
    });
    const text = await readFile(file, "utf8");
    const parsed = JSON.parse(text);
    assert.equal(parsed.meta.myOpenId, "ou_me");
    assert.equal(parsed.meta.updatedAt, 1234);
    const mode = (await stat(file)).mode & 0o777;
    assert.equal(mode, 0o600);
    const entries = await (await import("node:fs/promises")).readdir(dir);
    assert.deepEqual(entries, ["state.json"]);
  } finally {
    await cleanup();
  }
});

test("concurrent updates are serialized instead of losing writes", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"));
    await store.load();
    await Promise.all([
      store.update((draft) => {
        draft.meta.myOpenId = "ou_me";
      }),
      store.update((draft) => {
        draft.cursors.inbox = 99;
      }),
    ]);
    const state = new FeishuStore(store.filePath);
    const reloaded = await state.load();
    assert.equal(reloaded.meta.myOpenId, "ou_me");
    assert.equal(reloaded.cursors.inbox, 99);
  } finally {
    await cleanup();
  }
});

test("coerceState repairs unknown values on load", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const file = join(dir, "state.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      file,
      JSON.stringify({
        version: 99,
        followups: "nope",
        inboxItems: [inboxItem("om_1", 1), { messageId: "" }],
        seenMessageIds: ["om_1", 42],
        cursors: { inbox: 5, followup: "x" },
        meta: { myOpenId: 7 },
      }),
      "utf8",
    );
    const state = await new FeishuStore(file).load();
    assert.equal(state.version, 1);
    assert.equal(state.inboxItems.length, 1);
    assert.deepEqual(state.seenMessageIds, ["om_1"]);
    assert.deepEqual(state.cursors, { inbox: 5 });
    assert.equal(state.meta.myOpenId, "");
  } finally {
    await cleanup();
  }
});

test("pruneInboxItems drops entries past retention", () => {
  const now = 10 * 24 * 60 * 60 * 1000;
  const items = [inboxItem("om_new", now - 1000), inboxItem("om_old", now - 9 * 24 * 60 * 60 * 1000)];
  const kept = pruneInboxItems(items, 7, now);
  assert.deepEqual(
    kept.map((item) => item.messageId),
    ["om_new"],
  );
});

test("pruneSeenMessageIds keeps the most recent ids only", () => {
  const ids = ["a", "b", "c", "d"];
  assert.deepEqual(pruneSeenMessageIds(ids, 2), ["c", "d"]);
  assert.deepEqual(pruneSeenMessageIds([], 2), []);
});

test("store keeps follow-ups and inbox items together", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"));
    await store.update((draft) => {
      draft.inboxItems.push({
        messageId: message().messageId,
        chatId: "oc_chat",
        chatType: "group",
        chatName: "项目群",
        threadId: "",
        senderId: "ou_1",
        senderName: "同事",
        content: "hi",
        createTime: "2026-01-01 10:00",
        seenAt: 1,
        priority: "medium",
        status: "new",
        isMention: true,
        appLink: "",
        dispatchedAt: null,
        dispatchedAgentId: "",
        triagedAt: null,
      });
    });
    const state = store.snapshot();
    assert.equal(state.inboxItems.length, 1);
    assert.equal(state.followups.length, 0);
  } finally {
    await cleanup();
  }
});
