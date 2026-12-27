import assert from "node:assert/strict";
import test from "node:test";
import {
  PARENT_AGENT_ID_LABEL,
  WATCH_OWNER_LABEL,
  isExplicitTargetSource,
  parentAgentIdFromLabels,
  prefersSelfWatchOwner,
  resolveTargetAgent,
  resolveAutoFollowTarget,
} from "../server/target-routing.ts";

test("explicit target wins over everything else", () => {
  const result = resolveTargetAgent({
    targetAgentId: "agent_explicit",
    wakeParent: true,
    callerAgentId: "agent_caller",
    parentAgentId: "agent_parent",
    labels: { [PARENT_AGENT_ID_LABEL]: "agent_label" },
  });
  assert.equal(result.targetAgentId, "agent_explicit");
  assert.equal(result.source, "explicit");
});

test("explicit target is trimmed and empty values are ignored", () => {
  const result = resolveTargetAgent({
    targetAgentId: "   ",
    callerAgentId: "agent_caller",
  });
  assert.equal(result.targetAgentId, "agent_caller");
  assert.equal(result.source, "caller");
});

test("wakeParent false keeps the work in the calling agent", () => {
  const result = resolveTargetAgent({
    wakeParent: false,
    callerAgentId: "agent_caller",
    parentAgentId: "agent_parent",
    labels: { [PARENT_AGENT_ID_LABEL]: "agent_label" },
  });
  assert.equal(result.targetAgentId, "agent_caller");
  assert.equal(result.source, "caller");
});

test("parent label is preferred over parent context", () => {
  const result = resolveTargetAgent({
    callerAgentId: "agent_caller",
    parentAgentId: "agent_parent",
    labels: { [PARENT_AGENT_ID_LABEL]: " agent_label " },
  });
  assert.equal(result.targetAgentId, "agent_label");
  assert.equal(result.source, "parent-label");
});

test("parent context is used when no label exists", () => {
  const result = resolveTargetAgent({
    callerAgentId: "agent_caller",
    parentAgentId: "agent_parent",
    labels: {},
  });
  assert.equal(result.targetAgentId, "agent_parent");
  assert.equal(result.source, "parent-context");
});

test("falls back to the caller with an explanatory note", () => {
  const result = resolveTargetAgent({ callerAgentId: "agent_caller", labels: {} });
  assert.equal(result.targetAgentId, "agent_caller");
  assert.equal(result.source, "caller");
  assert.match(result.note ?? "", /调用方/);
});

test("missing everything yields an empty target", () => {
  const result = resolveTargetAgent({ callerAgentId: "" });
  assert.equal(result.targetAgentId, "");
  assert.equal(result.source, "caller");
});

test("parentAgentIdFromLabels ignores unrelated labels", () => {
  assert.equal(parentAgentIdFromLabels({ other: "x" }), "");
  assert.equal(parentAgentIdFromLabels({ [PARENT_AGENT_ID_LABEL]: " agent_1 " }), "agent_1");
  assert.equal(parentAgentIdFromLabels(undefined), "");
});

test("autoFollowAfterSend routes a subagent with parent context to its parent", () => {
  const result = resolveAutoFollowTarget({
    senderAgentId: "agent_sub",
    parentAgentId: "agent_parent",
    labels: {},
  });
  assert.equal(result.targetAgentId, "agent_parent");
  assert.equal(result.source, "parent-context");
});

test("autoFollowAfterSend routes a subagent with parent label to its parent", () => {
  const result = resolveAutoFollowTarget({
    senderAgentId: "agent_sub",
    parentAgentId: null,
    labels: { [PARENT_AGENT_ID_LABEL]: "agent_parent" },
  });
  assert.equal(result.targetAgentId, "agent_parent");
  assert.equal(result.source, "parent-label");
});

test("autoFollowAfterSend keeps a top-level sender on itself", () => {
  const result = resolveAutoFollowTarget({
    senderAgentId: "agent_main",
    parentAgentId: null,
    labels: null,
  });
  assert.equal(result.targetAgentId, "agent_main");
  assert.equal(result.source, "caller");
});

test("self watch-owner label keeps target ownership on the calling subagent", () => {
  const labels = { [WATCH_OWNER_LABEL]: " Self " };
  assert.equal(prefersSelfWatchOwner(labels), true);
  assert.equal(prefersSelfWatchOwner({ [WATCH_OWNER_LABEL]: "agent" }), false);
  assert.equal(prefersSelfWatchOwner(undefined), false);

  const result = resolveTargetAgent({
    callerAgentId: "agent_sub",
    parentAgentId: "agent_parent",
    labels: { [WATCH_OWNER_LABEL]: "self", [PARENT_AGENT_ID_LABEL]: "agent_label" },
  });
  assert.equal(result.targetAgentId, "agent_sub");
  assert.equal(result.source, "caller");

  const auto = resolveAutoFollowTarget({
    senderAgentId: "agent_sub",
    parentAgentId: "agent_parent",
    labels: { [WATCH_OWNER_LABEL]: "self" },
  });
  assert.equal(auto.targetAgentId, "agent_sub");
  assert.equal(auto.source, "caller");
});

test("wakeParent true and explicit targets still win over self watch-owner", () => {
  const labels = { [WATCH_OWNER_LABEL]: "self" };
  const parent = resolveTargetAgent({
    callerAgentId: "agent_sub",
    parentAgentId: "agent_parent",
    wakeParent: true,
    labels,
  });
  assert.equal(parent.targetAgentId, "agent_parent");
  assert.equal(parent.source, "parent-context");

  const explicit = resolveTargetAgent({
    targetAgentId: "agent_chosen",
    callerAgentId: "agent_sub",
    parentAgentId: "agent_parent",
    labels,
  });
  assert.equal(explicit.targetAgentId, "agent_chosen");
  assert.equal(explicit.source, "explicit");
});

test("only auto-send is treated as an automatic target source", () => {
  assert.equal(isExplicitTargetSource("explicit"), true);
  assert.equal(isExplicitTargetSource("caller"), true);
  assert.equal(isExplicitTargetSource("parent-label"), true);
  assert.equal(isExplicitTargetSource("parent-context"), true);
  assert.equal(isExplicitTargetSource("inbox-dispatch"), true);
  assert.equal(isExplicitTargetSource(" auto-send "), false);
  assert.equal(isExplicitTargetSource(""), false);
});
