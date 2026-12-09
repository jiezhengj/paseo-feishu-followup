import assert from "node:assert/strict";
import test from "node:test";
import {
  clockMinutes,
  isQuietHours,
  isValidClockTime,
  parseClockTime,
} from "../server/quiet-hours.ts";

function at(hour: number, minute = 0): Date {
  return new Date(2026, 0, 15, hour, minute, 0, 0);
}

test("parseClockTime accepts 24 hour values", () => {
  assert.deepEqual(parseClockTime("22:00"), { hours: 22, minutes: 0 });
  assert.deepEqual(parseClockTime("00:05"), { hours: 0, minutes: 5 });
  assert.deepEqual(parseClockTime(" 9:30 "), { hours: 9, minutes: 30 });
});

test("parseClockTime rejects malformed values", () => {
  for (const value of ["", "24:00", "9", "09:60", "09:0", "-1:00", "09:00:00", "abc"]) {
    assert.equal(parseClockTime(value), null, value);
  }
});

test("isValidClockTime mirrors parseClockTime", () => {
  assert.equal(isValidClockTime("09:00"), true);
  assert.equal(isValidClockTime("9:00"), true);
  assert.equal(isValidClockTime("09:00am"), false);
});

test("clockMinutes exposes total minutes", () => {
  assert.equal(clockMinutes("00:00"), 0);
  assert.equal(clockMinutes("23:59"), 23 * 60 + 59);
  assert.equal(clockMinutes("oops"), null);
});

test("same day quiet hours include start and exclude end", () => {
  assert.equal(isQuietHours(at(12, 59), "13:00", "14:00"), false);
  assert.equal(isQuietHours(at(13, 0), "13:00", "14:00"), true);
  assert.equal(isQuietHours(at(13, 30), "13:00", "14:00"), true);
  assert.equal(isQuietHours(at(14, 0), "13:00", "14:00"), false);
});

test("cross midnight quiet hours span both sides of midnight", () => {
  assert.equal(isQuietHours(at(21, 59), "22:00", "09:00"), false);
  assert.equal(isQuietHours(at(22, 0), "22:00", "09:00"), true);
  assert.equal(isQuietHours(at(23, 59), "22:00", "09:00"), true);
  assert.equal(isQuietHours(at(0, 0), "22:00", "09:00"), true);
  assert.equal(isQuietHours(at(8, 59), "22:00", "09:00"), true);
  assert.equal(isQuietHours(at(9, 0), "22:00", "09:00"), false);
});

test("invalid or empty bounds never enable quiet hours", () => {
  assert.equal(isQuietHours(at(23, 0), "", ""), false);
  assert.equal(isQuietHours(at(23, 0), "22:00", "25:00"), false);
  assert.equal(isQuietHours(at(23, 0), "abc", "09:00"), false);
});

test("equal bounds mean no quiet window instead of a full day", () => {
  assert.equal(isQuietHours(at(10, 0), "09:00", "09:00"), false);
});

test("timestamps in milliseconds are accepted", () => {
  assert.equal(isQuietHours(at(23, 0).getTime(), "22:00", "09:00"), true);
});
