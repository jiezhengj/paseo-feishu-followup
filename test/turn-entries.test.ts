import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeTurnId,
  pageCutTurnStart,
  selectTurnEntries,
} from "../server/turn-entries.ts";

interface Entry {
  turnId?: string | null;
  item: { type: string };
}

function entry(turnId: string | null | undefined, type = "tool_call"): Entry {
  return { turnId, item: { type } };
}

test("normalizeTurnId strips the ACP deferred-turn suffix", () => {
  assert.equal(normalizeTurnId("acp:f380a3fc:final"), "acp:f380a3fc");
  assert.equal(normalizeTurnId("acp:msg_1"), "acp:msg_1");
  assert.equal(normalizeTurnId(":final"), "");
});

test("selectTurnEntries keeps every row of the finished turn", () => {
  const page = [
    entry("acp:old", "assistant_message"),
    entry("acp:turn", "user_message"),
    entry("acp:turn", "tool_call"),
    entry("acp:turn", "assistant_message"),
  ];
  const entries = selectTurnEntries(page, "acp:turn");
  assert.deepEqual(
    entries.map((item) => item.item.type),
    ["user_message", "tool_call", "assistant_message"],
  );
});

test("selectTurnEntries matches a `:final` turn against plain rows", () => {
  const page = [entry("acp:f380", "tool_call"), entry("acp:f380", "assistant_message")];
  assert.equal(selectTurnEntries(page, "acp:f380:final").length, 2);
  assert.equal(selectTurnEntries(page, "acp:f380").length, 2);
});

test("selectTurnEntries returns the whole page for a null turn id", () => {
  const page = [entry("acp:a", "tool_call"), entry("acp:b", "assistant_message")];
  assert.equal(selectTurnEntries(page, null).length, 2);
  assert.equal(selectTurnEntries(page, undefined).length, 2);
});

test("selectTurnEntries ignores rows without a turn id", () => {
  const page = [entry(undefined, "tool_call"), entry("acp:turn", "tool_call")];
  assert.equal(selectTurnEntries(page, "acp:turn").length, 1);
});

test("pageCutTurnStart flags a page that began inside the turn", () => {
  const page = [entry("acp:turn"), entry("acp:turn"), entry("acp:turn")];
  const entries = selectTurnEntries(page, "acp:turn");
  assert.equal(pageCutTurnStart(page, entries, 3), true);
  assert.equal(pageCutTurnStart(page, entries, 50), false);

  const wholePage = [entry("acp:older"), entry("acp:turn")];
  const wholeEntries = selectTurnEntries(wholePage, "acp:turn");
  assert.equal(pageCutTurnStart(wholePage, wholeEntries, 2), false);
  assert.equal(pageCutTurnStart(wholePage, [], 2), false);
});
