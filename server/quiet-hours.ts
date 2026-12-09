/**
 * Quiet-hours evaluation.
 *
 * Windows that start and end on the same side of midnight (13:00 to 14:00) and
 * windows that cross midnight (22:00 to 09:00) both have to work, so the check
 * compares minutes since the local midnight of `now`.
 */

export interface ClockTime {
  hours: number;
  minutes: number;
}

const CLOCK_PATTERN = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export function parseClockTime(value: string): ClockTime | null {
  const trimmed = (value ?? "").trim();
  const match = CLOCK_PATTERN.exec(trimmed);
  if (!match) return null;
  return { hours: Number(match[1]), minutes: Number(match[2]) };
}

export function clockMinutes(value: string): number | null {
  const parsed = parseClockTime(value);
  if (!parsed) return null;
  return parsed.hours * 60 + parsed.minutes;
}

export function isValidClockTime(value: string): boolean {
  return parseClockTime(value) !== null;
}

/**
 * True when `now` falls inside the quiet window.
 *
 * An invalid or missing bound, or a window whose start equals its end, means
 * "no quiet hours": a typo must never silence the plugin for a whole day.
 */
export function isQuietHours(now: Date | number, start: string, end: string): boolean {
  const startMinutes = clockMinutes(start);
  const endMinutes = clockMinutes(end);
  if (startMinutes === null || endMinutes === null) return false;
  if (startMinutes === endMinutes) return false;

  const date = typeof now === "number" ? new Date(now) : now;
  if (Number.isNaN(date.getTime())) return false;
  const current = date.getHours() * 60 + date.getMinutes();

  if (startMinutes < endMinutes) {
    return current >= startMinutes && current < endMinutes;
  }
  return current >= startMinutes || current < endMinutes;
}
