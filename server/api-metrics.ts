import type { ApiCallMethod, ApiCallSource, ApiMetricsState } from "../shared/types.ts";
import { createEmptyApiMetrics } from "./store.ts";

/** Local calendar day key (`YYYY-MM-DD`) so daily counts match the user's clock. */
export function localDateKey(epochMs: number): string {
  const date = new Date(epochMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const QUOTA_ERROR_STALE_MS = 30 * 60 * 1000;

/**
 * Rolls the metrics bucket over when a new day starts, preserving up to 14
 * previous days for monthly projection. A quota error older than 30 minutes is
 * dropped here as well, so a stale flag can never outlive the day it happened.
 */
export function rollApiMetricsDay(current: ApiMetricsState, now: number): ApiMetricsState {
  const today = localDateKey(now);
  if (current.date === today) return current;
  const recentDays = [...current.recentDays];
  if (current.date && current.todayTotal > 0) {
    const existing = recentDays.find((entry) => entry.date === current.date);
    if (existing) existing.total = current.todayTotal;
    else recentDays.push({ date: current.date, total: current.todayTotal });
  }
  const fresh = createEmptyApiMetrics(today);
  const quotaAt = current.lastQuotaErrorAt;
  fresh.lastQuotaErrorAt =
    quotaAt !== null && now - quotaAt >= QUOTA_ERROR_STALE_MS ? null : quotaAt;
  fresh.recentDays = recentDays.slice(-14);
  return fresh;
}

export function recordApiMetrics(
  current: ApiMetricsState,
  input: {
    source: ApiCallSource;
    method: ApiCallMethod;
    count: number;
    quotaExceeded?: boolean;
    /** True only for a call that actually returned a result. */
    succeeded?: boolean;
    now: number;
  },
): ApiMetricsState {
  const rolled = rollApiMetricsDay(current, input.now);
  const count = Math.max(0, Math.round(input.count));
  // Any successful call proves the quota recovered, so the warning clears at
  // once instead of lingering for the rest of the month.
  let lastQuotaErrorAt = rolled.lastQuotaErrorAt;
  if (input.quotaExceeded === true) lastQuotaErrorAt = input.now;
  else if (input.succeeded === true) lastQuotaErrorAt = null;
  return {
    ...rolled,
    todayTotal: rolled.todayTotal + count,
    bySource: {
      ...rolled.bySource,
      [input.source]: (rolled.bySource[input.source] ?? 0) + count,
    },
    byMethod: {
      ...rolled.byMethod,
      [input.method]: (rolled.byMethod[input.method] ?? 0) + count,
    },
    lastQuotaErrorAt,
  };
}

/** Estimates monthly call volume from recent completed days plus today's pace. */
export function estimateMonthlyCalls(metrics: ApiMetricsState, now: number): number {
  const days = metrics.recentDays.filter((entry) => entry.date !== metrics.date);
  if (days.length > 0) {
    const sum = days.reduce((acc, entry) => acc + entry.total, 0) + metrics.todayTotal;
    return Math.round((sum / (days.length + 1)) * 30);
  }
  const date = new Date(now);
  const elapsedHours = Math.max(1, date.getHours() + date.getMinutes() / 60);
  return Math.round((metrics.todayTotal / elapsedHours) * 24 * 30);
}
