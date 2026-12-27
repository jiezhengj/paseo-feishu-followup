import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { FeishuStore, pruneFollowups } from "../server/store.ts";
import { followup, tempDir } from "./helpers.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = 100 * DAY;

test("pruneFollowups always keeps active records untouched", () => {
  const active = followup({
    id: "f_active",
    status: "active",
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    baselineMessageIds: ["om_b1", "om_b2"],
    seenMessageIds: ["om_s1"],
  });
  const result = pruneFollowups([active], NOW);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0], active);
  assert.deepEqual(result[0]?.baselineMessageIds, ["om_b1", "om_b2"]);
  assert.deepEqual(result[0]?.seenMessageIds, ["om_s1"]);
});

test("pruneFollowups removes ended records past retention and clears cold id arrays", () => {
  const active = followup({ id: "f_active", status: "active", createdAt: NOW - 90 * DAY });
  const tooOld = followup({
    id: "f_too_old",
    status: "closed",
    updatedAt: NOW - 31 * DAY,
    baselineMessageIds: ["om_old_base"],
    seenMessageIds: ["om_old_seen"],
  });
  const cold = followup({
    id: "f_cold",
    status: "timed_out",
    updatedAt: NOW - 25 * HOUR,
    closedAt: NOW - 25 * HOUR,
    baselineMessageIds: ["om_cold_base"],
    seenMessageIds: ["om_cold_seen"],
    replyCount: 3,
    targetAgentId: "agent_audit",
  });
  const warm = followup({
    id: "f_warm",
    status: "closed",
    closedAt: NOW - 2 * HOUR,
    baselineMessageIds: ["om_warm_base"],
    seenMessageIds: ["om_warm_seen"],
  });
  const atRetentionBoundary = followup({
    id: "f_boundary",
    status: "closed",
    updatedAt: NOW - 30 * DAY,
    baselineMessageIds: ["om_bound_base"],
    seenMessageIds: ["om_bound_seen"],
  });

  const result = pruneFollowups([active, tooOld, cold, warm, atRetentionBoundary], NOW);
  assert.deepEqual(
    result.map((item) => item.id),
    ["f_active", "f_cold", "f_warm", "f_boundary"],
  );
  const coldResult = result.find((item) => item.id === "f_cold");
  assert.deepEqual(coldResult?.baselineMessageIds, []);
  assert.deepEqual(coldResult?.seenMessageIds, []);
  assert.equal(coldResult?.closedAt, NOW - 25 * HOUR);
  assert.equal(coldResult?.replyCount, 3);
  assert.equal(coldResult?.targetAgentId, "agent_audit");
  const warmResult = result.find((item) => item.id === "f_warm");
  assert.deepEqual(warmResult?.baselineMessageIds, ["om_warm_base"]);
  assert.deepEqual(warmResult?.seenMessageIds, ["om_warm_seen"]);
  // Exactly 30 days old is still within retention, but older than 24h so it is cold.
  assert.equal(result.find((item) => item.id === "f_boundary")?.id, "f_boundary");
  assert.deepEqual(result.find((item) => item.id === "f_boundary")?.baselineMessageIds, []);
});

test("pruneFollowups resolves endedAt from closedAt, updatedAt, createdAt with valid positives", () => {
  const fromUpdatedAt = followup({
    id: "f_updated",
    status: "closed",
    closedAt: null,
    updatedAt: NOW - 31 * DAY,
    createdAt: NOW - 1 * HOUR,
  });
  const closedAtWins = followup({
    id: "f_closed_at",
    status: "closed",
    closedAt: NOW - 31 * DAY,
    updatedAt: NOW - 1 * HOUR,
    createdAt: NOW - 1 * HOUR,
  });
  const zeroClosedAtFallsBack = followup({
    id: "f_zero_closed",
    status: "closed",
    closedAt: 0,
    updatedAt: NOW - 31 * DAY,
    createdAt: NOW - 1 * HOUR,
  });
  const zeroEnded = followup({
    id: "f_zero_all",
    status: "closed",
    closedAt: null,
    updatedAt: 0,
    createdAt: 0,
    baselineMessageIds: ["om_zero_base"],
  });

  const result = pruneFollowups(
    [fromUpdatedAt, closedAtWins, zeroClosedAtFallsBack, zeroEnded],
    NOW,
  );
  assert.deepEqual(result.map((item) => item.id), ["f_zero_all"]);
  assert.deepEqual(result[0]?.baselineMessageIds, ["om_zero_base"]);
});

test("pruneFollowups caps closed history by maxClosed while preserving overall order", () => {
  const records = [
    followup({ id: "f_active_1", status: "active", createdAt: NOW - 100 * DAY }),
    followup({ id: "f_old", status: "closed", updatedAt: NOW - 10 * HOUR }),
    followup({ id: "f_mid", status: "closed", updatedAt: NOW - 5 * HOUR }),
    followup({ id: "f_new", status: "closed", updatedAt: NOW - 2 * HOUR }),
    followup({ id: "f_newest", status: "closed", updatedAt: NOW - 1 * HOUR }),
    followup({ id: "f_active_2", status: "active", createdAt: NOW - 100 * DAY }),
  ];
  const custom = pruneFollowups(records, NOW, { maxClosed: 2 });
  assert.deepEqual(
    custom.map((item) => item.id),
    ["f_active_1", "f_new", "f_newest", "f_active_2"],
  );

  const many = Array.from({ length: 205 }, (_, index) =>
    followup({
      id: `f_closed_${index}`,
      status: "closed",
      updatedAt: NOW - (205 - index) * 1000,
    }),
  );
  const capped = pruneFollowups(many, NOW);
  assert.equal(capped.length, 200);
  assert.equal(capped[0]?.id, "f_closed_5");
  assert.equal(capped[199]?.id, "f_closed_204");
});

test("FeishuStore applyUpdate prunes follow-up history using the injected clock", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const store = new FeishuStore(join(dir, "state.json"), () => NOW);
    await store.load();
    await store.update((draft) => {
      draft.followups.push(
        followup({
          id: "f_active",
          status: "active",
          createdAt: 1,
          updatedAt: 1,
          baselineMessageIds: ["om_active_base"],
          seenMessageIds: ["om_active_seen"],
        }),
        followup({
          id: "f_cold",
          status: "closed",
          closedAt: NOW - 25 * HOUR,
          updatedAt: NOW - 25 * HOUR,
          baselineMessageIds: ["om_cold_base"],
          seenMessageIds: ["om_cold_seen"],
        }),
        followup({
          id: "f_expired",
          status: "closed",
          closedAt: NOW - 31 * DAY,
          updatedAt: NOW - 31 * DAY,
        }),
      );
    });
    const saved = store.snapshot();
    assert.deepEqual(saved.followups.map((item) => item.id), ["f_active", "f_cold"]);
    assert.deepEqual(saved.followups[0]?.baselineMessageIds, ["om_active_base"]);
    assert.deepEqual(saved.followups[1]?.baselineMessageIds, []);
    assert.deepEqual(saved.followups[1]?.seenMessageIds, []);
    assert.equal(saved.meta.updatedAt, NOW);
  } finally {
    await cleanup();
  }
});
