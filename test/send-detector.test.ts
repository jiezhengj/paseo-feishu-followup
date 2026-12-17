import assert from "node:assert/strict";
import test from "node:test";
import { detectOutboundSends } from "../server/send-detector.ts";

/** Real open_message_ids: `om_` plus 30+ characters, as lark-cli returns them. */
const SENT = "om_x100b7ee37419e4a8b4bdf792a397575";
const SENT2 = "om_x100b7ee37419e4a8b4bdf792a397576";
const EQ = "om_x100b7ee37419e4a8b4bdf792a397577";
const REPLY = "om_x100b7ee37419e4a8b4bdf792a397578";
const BOT = "om_x100b7ee37419e4a8b4bdf792a397579";
const FIRST = "om_x100b7ee37419e4a8b4bdf792a39757a";
const SECOND = "om_x100b7ee37419e4a8b4bdf792a39757b";
const SAME = "om_x100b7ee37419e4a8b4bdf792a39757c";

test("detects a plain --chat-id send and reads the sent message id", () => {
  const sends = detectOutboundSends(
    'lark-cli --profile demo --as user im +messages-send --chat-id oc_1 --text "你好"',
    `{"ok":true,"data":{"message_id":"${SENT}"}}`,
  );

  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0], {
    kind: "send",
    chatId: "oc_1",
    userId: "",
    messageId: "",
    replyInThread: false,
    sentMessageIds: [SENT],
    asIdentity: "user",
  });
});

test("detects a private send by --user-id", () => {
  const sends = detectOutboundSends(
    "lark-cli im +messages-send --user-id ou_peer --text 收到",
    SENT2,
  );

  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.userId, "ou_peer");
  assert.equal(sends[0]?.chatId, "");
  assert.equal(sends[0]?.asIdentity, "");
  assert.deepEqual(sends[0]?.sentMessageIds, [SENT2]);
});

test("supports --flag=value and quoted values with spaces", () => {
  const sends = detectOutboundSends(
    'lark-cli im +messages-send --chat-id=oc_2 "--text=hello lark-cli world"',
    EQ,
  );

  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.chatId, "oc_2");
});

test("detects a threaded reply", () => {
  const sends = detectOutboundSends(
    'lark-cli im +messages-reply --message-id om_parent --reply-in-thread --text "跟进一下"',
    REPLY,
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
    BOT,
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
    `{"a":"${FIRST}"}\n{"b":"${SECOND}"}`,
  );

  assert.equal(sends.length, 2);
  assert.equal(sends[0]?.chatId, "oc_1");
  assert.equal(sends[1]?.userId, "ou_1");
  assert.deepEqual(sends[0]?.sentMessageIds, [FIRST]);
  assert.deepEqual(sends[1]?.sentMessageIds, [SECOND]);
});

test("deduplicates extracted message ids", () => {
  const sends = detectOutboundSends(
    "lark-cli im +messages-send --chat-id oc_1 --text hi",
    `${SAME} ${SAME}`,
  );

  assert.deepEqual(sends[0]?.sentMessageIds, [SAME]);
});

test("ignores message id placeholders quoted in the body", () => {
  const body = "示例 id 是 om_xxx，脱敏后是 om_da5****************dfe";
  const sends = detectOutboundSends(
    `lark-cli im +messages-send --chat-id oc_1 --text "${body}"`,
    JSON.stringify({ ok: true, data: { content: body } }),
  );

  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0]?.sentMessageIds, []);
});

test("never reads an id out of the body, even a well-formed one", () => {
  const body = `参考这条消息 ${SENT}`;
  const sends = detectOutboundSends(
    `lark-cli im +messages-send --chat-id oc_1 --text "${body}"`,
    JSON.stringify({ ok: true, data: { content: body } }),
  );

  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0]?.sentMessageIds, []);
});

test("keeps the id the CLI actually returns next to a body quoting another", () => {
  const sends = detectOutboundSends(
    `lark-cli im +messages-send --chat-id oc_1 --text "参考 ${FIRST}"`,
    `{"content":"参考 ${FIRST}","data":{"message_id":"${SECOND}"}}`,
  );

  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0]?.sentMessageIds, [SECOND]);
});

test("skips heredoc bodies with odd quotes before parsing later continued lark-cli sends", () => {
  const command = [
    "cat <<'EOF' > /tmp/msg.txt",
    "don't \"quote\" me; lark-cli im +messages-send --chat-id oc_fake --text fake",
    "EOF",
    "lark-cli --profile sheng-yi --as user im +messages-send \\",
    "  --chat-id oc_real \\",
    '  --text "hello world"',
    "lark-cli --profile sheng-yi --as user im +messages-reply \\",
    "  --message-id om_parent \\",
    "  --text \"got it\"",
  ].join("\n");

  const sends = detectOutboundSends(
    command,
    `{"message_id":"${SENT}"}\n{"message_id":"${SENT2}"}`,
  );

  assert.equal(sends.length, 2);
  assert.equal(sends[0]?.kind, "send");
  assert.equal(sends[0]?.chatId, "oc_real");
  assert.equal(sends[0]?.asIdentity, "user");
  assert.equal(sends[1]?.kind, "reply");
  assert.equal(sends[1]?.messageId, "om_parent");
  assert.equal(sends[1]?.asIdentity, "user");
  assert.deepEqual(sends[0]?.sentMessageIds, [SENT]);
  assert.deepEqual(sends[1]?.sentMessageIds, [SENT2]);
});

test("skips <<-EOF bodies with tab-indented delimiters and double-quoted delimiters", () => {
  const command = [
    'cat <<-"\tEND" > /tmp/msg.txt',
    "\tdon't break; lark-cli im +messages-send --chat-id oc_fake",
    "\tEND",
    'lark-cli im +messages-send --chat-id oc_after --text "ok"',
  ].join("\n").replace('"\tEND"', '"END"');

  const sends = detectOutboundSends(command, SENT);

  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.chatId, "oc_after");
});

test("treats a backslash-newline glued to an argument as a token boundary", () => {
  const command = [
    "lark-cli --profile sheng-yi --as user im +messages-send --chat-id oc_glued\\",
    '--text "写真"',
  ].join("\n");

  const sends = detectOutboundSends(command, SENT);

  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.chatId, "oc_glued");
  assert.equal(sends[0]?.asIdentity, "user");
});
