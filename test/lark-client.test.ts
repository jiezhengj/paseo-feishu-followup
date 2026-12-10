import assert from "node:assert/strict";
import test from "node:test";
import {
  createLarkClient,
  formatLarkTime,
  normalizeMessage,
  normalizeMessages,
} from "../server/lark-client.ts";
import type { LarkRunner } from "../server/lark-client.ts";

interface Call {
  command: string;
  args: readonly string[];
}

function fakeRunner(payload: unknown, calls: Call[] = []): LarkRunner {
  return async (command, args) => {
    calls.push({ command, args });
    return { stdout: JSON.stringify(payload), stderr: "" };
  };
}

function messagePayload(id: string, extra: Record<string, unknown> = {}) {
  return {
    message_id: id,
    chat_id: "oc_chat",
    chat_type: "group",
    chat_name: "项目群",
    msg_type: "text",
    create_time: "2026-01-01 10:00",
    content: "你好",
    sender: { id: "ou_sender", name: "同事", sender_type: "user" },
    message_app_link: "https://example.com/m",
    ...extra,
  };
}

test("whoami parses the identity envelope", async () => {
  const calls: Call[] = [];
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: fakeRunner(
      {
        ok: true,
        data: {
          profile: "default",
          appId: "cli_demo",
          brand: "feishu",
          identity: "user",
          tokenStatus: "ready",
          onBehalfOf: { userName: "张三", openId: "ou_me" },
        },
      },
      calls,
    ),
  });

  const identity = await client.whoami();
  assert.equal(identity.userName, "张三");
  assert.equal(identity.openId, "ou_me");
  assert.equal(identity.tokenStatus, "ready");
  assert.deepEqual(calls[0]?.args, ["--as", "user", "whoami", "--json"]);
});

test("an empty profile never adds --profile", async () => {
  const calls: Call[] = [];
  const client = createLarkClient({
    cliPath: "/opt/lark-cli",
    profile: "   ",
    runner: fakeRunner({ ok: true, data: { messages: [] } }, calls),
  });

  await client.listChatMessages({ chatId: "oc_chat" });
  assert.equal(calls[0]?.command, "/opt/lark-cli");
  assert.equal(calls[0]?.args.includes("--profile"), false);
  assert.deepEqual(calls[0]?.args.slice(0, 3), ["--as", "user", "im"]);
});

test("a configured profile is passed before --as user", async () => {
  const calls: Call[] = [];
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "work",
    runner: fakeRunner({ ok: true, data: { messages: [] } }, calls),
  });

  await client.listChatMessages({ chatId: "oc_chat", pageSize: 500 });
  assert.deepEqual(calls[0]?.args.slice(0, 4), ["--profile", "work", "--as", "user"]);
  const args = calls[0]?.args ?? [];
  const pageSize = args[args.indexOf("--page-size") + 1];
  assert.equal(pageSize, "50");
  assert.ok(args.includes("--no-reactions"));
});

test("listChatMessages requires a chat or user id", async () => {
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: fakeRunner({ ok: true, data: { messages: [] } }),
  });
  await assert.rejects(() => client.listChatMessages({}), /chatId or userId/);
});

test("listChatMessages flattens thread replies", async () => {
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: fakeRunner({
      ok: true,
      data: {
        messages: [
          messagePayload("om_root", {
            thread_id: "omt_1",
            thread_replies: [messagePayload("om_reply_1"), messagePayload("om_reply_2")],
          }),
        ],
      },
    }),
  });

  const messages = await client.listChatMessages({ chatId: "oc_chat" });
  assert.deepEqual(
    messages.map((item) => item.messageId),
    ["om_root", "om_reply_1", "om_reply_2"],
  );
  assert.equal(messages[0]?.threadId, "omt_1");
});

test("searchMessages maps filters to official flags", async () => {
  const calls: Call[] = [];
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: fakeRunner({ ok: true, data: { messages: [] } }, calls),
  });

  await client.searchMessages({
    chatType: "group",
    isAtMe: true,
    excludeBotSender: true,
    startTime: new Date(2026, 0, 1, 9, 0, 0).getTime(),
    endTime: new Date(2026, 0, 1, 18, 0, 0).getTime(),
  });

  const args = calls[0]?.args ?? [];
  assert.ok(args.includes("--is-at-me"));
  assert.ok(args.includes("--chat-type"));
  assert.equal(args[args.indexOf("--chat-type") + 1], "group");
  assert.ok(args.includes("--exclude-sender-type"));
  assert.equal(args[args.indexOf("--exclude-sender-type") + 1], "bot");
  assert.match(args[args.indexOf("--start") + 1] ?? "", /^2026-01-01T09:00:00[+-]\d{2}:\d{2}$/);
});

test("read status returns null instead of throwing", async () => {
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: async () => {
      throw new Error("missing scope");
    },
  });
  assert.equal(await client.getMessagesReadStatus(["om_1"]), null);
  assert.deepEqual(await client.getMessagesReadStatus([]), new Map());
});

test("read status sends ids in batches of fifty", async () => {
  const calls: Call[] = [];
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: async (command, args) => {
      calls.push({ command, args });
      return {
        stdout: JSON.stringify({
          ok: true,
          data: { items: [{ message_id: "om_1", is_read: true }], invalid_message_ids: [] },
        }),
        stderr: "",
      };
    },
  });

  const ids = Array.from({ length: 51 }, (_, index) => `om_${index + 1}`);
  const statuses = await client.getMessagesReadStatus(ids);
  assert.equal(calls.length, 2);
  assert.equal(statuses?.get("om_1"), true);
});

test("failed envelopes surface the CLI message", async () => {
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: fakeRunner({ ok: false, error: { message: "token expired" } }),
  });
  await assert.rejects(() => client.whoami(), /token expired/);
});

test("non JSON output is rejected with a short preview", async () => {
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: async () => ({ stdout: "command not found", stderr: "" }),
  });
  await assert.rejects(() => client.whoami(), /non-JSON/);
});

test("normalizeMessage keeps unknown chat types as unknown", () => {
  const parsed = normalizeMessage(messagePayload("om_1", { chat_type: "" }));
  assert.equal(parsed?.chatType, "unknown");
  assert.equal(parsed?.isBot, false);
});

test("normalizeMessages skips entries without an id", () => {
  const parsed = normalizeMessages([{ content: "no id" }, messagePayload("om_2")]);
  assert.deepEqual(
    parsed.map((item) => item.messageId),
    ["om_2"],
  );
});

test("formatLarkTime keeps the local offset", () => {
  const formatted = formatLarkTime(new Date(2026, 5, 1, 8, 5, 9).getTime());
  assert.match(formatted, /^2026-06-01T08:05:09[+-]\d{2}:\d{2}$/);
});

test("listThreadMessages calls the thread endpoint with the official flags", async () => {
  const calls: Call[] = [];
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: fakeRunner(
      {
        ok: true,
        data: {
          messages: [messagePayload("om_reply_1", { thread_id: "", chat_id: "" })],
        },
      },
      calls,
    ),
  });

  const messages = await client.listThreadMessages({
    threadId: "omt_9",
    chatId: "oc_chat",
    pageSize: 80,
    order: "desc",
  });

  const args = calls[0]?.args ?? [];
  assert.deepEqual(
    args.slice(0, 4),
    ["--as", "user", "im", "+threads-messages-list"],
  );
  assert.equal(args.includes("--thread"), true);
  assert.equal(args[args.indexOf("--thread") + 1], "omt_9");
  assert.equal(args[args.indexOf("--order") + 1], "desc");
  assert.equal(args[args.indexOf("--page-size") + 1], "50");
  assert.equal(args.includes("--no-reactions"), false);
  assert.equal(args[args.indexOf("--format") + 1], "json");

  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.messageId, "om_reply_1");
  assert.equal(messages[0]?.threadId, "omt_9");
  assert.equal(messages[0]?.chatId, "oc_chat");
});

test("listThreadMessages requires a thread id", async () => {
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: fakeRunner({ ok: true, data: { messages: [] } }),
  });
  await assert.rejects(() => client.listThreadMessages({ threadId: " " }), /needs threadId/);
});

test("getChatInfo asks the chat endpoint and reads mode, name and topic type", async () => {
  const calls: Call[] = [];
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: fakeRunner(
      { ok: true, data: { chat_mode: "group", name: "项目群", group_message_type: "thread" } },
      calls,
    ),
  });

  const info = await client.getChatInfo("oc_chat");
  assert.deepEqual(info, { chatMode: "group", name: "项目群", groupMessageType: "thread" });
  assert.deepEqual(calls[0]?.args, [
    "--as",
    "user",
    "im",
    "chats",
    "get",
    "--chat-id",
    "oc_chat",
    "--json",
  ]);
});

test("getChatInfo falls back to empty strings for a p2p chat", async () => {
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: fakeRunner({ ok: true, data: { chat_mode: "p2p" } }),
  });

  assert.deepEqual(await client.getChatInfo("oc_p2p"), {
    chatMode: "p2p",
    name: "",
    groupMessageType: "",
  });
});

test("getMessages sends one mget call and normalizes the batch", async () => {
  const calls: Call[] = [];
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: fakeRunner(
      { ok: true, data: { items: [messagePayload("om_1"), messagePayload("om_2")] } },
      calls,
    ),
  });

  const messages = await client.getMessages(["om_1", "om_2"]);
  assert.deepEqual(
    messages.map((entry) => entry.messageId),
    ["om_1", "om_2"],
  );
  assert.deepEqual(calls[0]?.args, [
    "--as",
    "user",
    "im",
    "+messages-mget",
    "--message-ids",
    "om_1,om_2",
    "--json",
  ]);
});

test("getMessages accepts a bare array and skips the CLI for no ids", async () => {
  const calls: Call[] = [];
  const client = createLarkClient({
    cliPath: "lark-cli",
    profile: "",
    runner: fakeRunner([messagePayload("om_3")], calls),
  });

  assert.deepEqual(
    (await client.getMessages(["om_3"])).map((entry) => entry.messageId),
    ["om_3"],
  );
  assert.deepEqual(await client.getMessages([]), []);
  assert.equal(calls.length, 1);
});
