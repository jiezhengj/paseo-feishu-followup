import assert from "node:assert/strict";
import test from "node:test";
import {
  PARENT_AGENT_ID_LABEL,
  parentAgentIdFromLabels,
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
