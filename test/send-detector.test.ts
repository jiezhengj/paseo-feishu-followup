import assert from "node:assert/strict";
import test from "node:test";
import { detectOutboundSends } from "../server/send-detector.ts";

test("detects a plain --chat-id send and reads the sent message id", () => {
  const sends = detectOutboundSends(
    'lark-cli --profile demo --as user im +messages-send --chat-id oc_1 --text "你好"',
    '{"ok":true,"data":{"message_id":"om_sent1"}}',
  );

  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0], {
    kind: "send",
    chatId: "oc_1",
    userId: "",
    messageId: "",
    replyInThread: false,
    sentMessageIds: ["om_sent1"],
    asIdentity: "user",
  });
});

test("detects a private send by --user-id", () => {
  const sends = detectOutboundSends(
    "lark-cli im +messages-send --user-id ou_peer --text 收到",
    "om_sent2",
  );

  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.userId, "ou_peer");
  assert.equal(sends[0]?.chatId, "");
  assert.equal(sends[0]?.asIdentity, "");
  assert.deepEqual(sends[0]?.sentMessageIds, ["om_sent2"]);
});

test("supports --flag=value and quoted values with spaces", () => {
  const sends = detectOutboundSends(
    'lark-cli im +messages-send --chat-id=oc_2 "--text=hello lark-cli world"',
    "om_eq",
  );

  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.chatId, "oc_2");
});

test("detects a threaded reply", () => {
  const sends = detectOutboundSends(
    'lark-cli im +messages-reply --message-id om_parent --reply-in-thread --text "跟进一下"',
    "om_reply",
  );

  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.kind, "reply");
  assert.equal(sends[0]?.messageId, "om_parent");
  assert.equal(sends[0]?.replyInThread, true);
});

test("ignores a dry-run that never sent anything", () => {
  const sends = detectOutboundSends(
    "lark-cli im +messages-send --chat-id oc_1 --text hi --dry-run",
    "dry run ok",
  );

  assert.deepEqual(sends, []);
});

test("keeps a bot-identity send so the caller can skip it", () => {
  const sends = detectOutboundSends(
    "lark-cli --as bot im +messages-send --chat-id oc_1 --text hi",
    "om_bot",
  );

  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.asIdentity, "bot");
});

test("ignores commands that are not lark-cli sends", () => {
  assert.deepEqual(detectOutboundSends("git status --short && npm test", "ok"), []);
  assert.deepEqual(
    detectOutboundSends("lark-cli im +chat-messages-list --chat-id oc_1", "[]"),
    [],
  );
  assert.deepEqual(
    detectOutboundSends('echo "lark-cli im +messages-send --chat-id oc_fake"', "om_fake"),
    [],
  );
});

test("handles several sends on one command line", () => {
  const sends = detectOutboundSends(
    "lark-cli im +messages-send --chat-id oc_1 --text a && lark-cli im +messages-send --user-id ou_1 --text b",
    '{"a":"om_first"}\n{"b":"om_second"}',
  );

  assert.equal(sends.length, 2);
  assert.equal(sends[0]?.chatId, "oc_1");
  assert.equal(sends[1]?.userId, "ou_1");
  assert.deepEqual(sends[0]?.sentMessageIds, ["om_first"]);
  assert.deepEqual(sends[1]?.sentMessageIds, ["om_second"]);
});

test("deduplicates extracted message ids", () => {
  const sends = detectOutboundSends(
    "lark-cli im +messages-send --chat-id oc_1 --text hi",
    "om_same om_same",
  );

  assert.deepEqual(sends[0]?.sentMessageIds, ["om_same"]);
});
