/** The part of a timeline entry this module needs. */
export interface TimelineEntryLike {
  turnId?: string | null;
  item: { type: string };
}

/**
 * An ACP provider may close a deferred turn under a `<turnId>:final` id, while
 * the rows it wrote keep the plain id (or the other way round). Comparing the
 * two sides with the suffix removed keeps such turns matchable.
 */
export function normalizeTurnId(turnId: string): string {
  return turnId.replace(/:final$/, "");
}

/**
 * The entries belonging to the turn that just finished, from a tail page of the
 * timeline. A null turn id means "everything in the page".
 */
export function selectTurnEntries<Entry extends TimelineEntryLike>(
  pageEntries: readonly Entry[],
  turnId: string | null | undefined,
): Entry[] {
  if (turnId === null || turnId === undefined) return [...pageEntries];
  const wanted = normalizeTurnId(turnId);
  return pageEntries.filter(
    (entry) => typeof entry.turnId === "string" && normalizeTurnId(entry.turnId) === wanted,
  );
}

/**
 * True when the page started inside the turn, i.e. rows before it were cut off
 * by the limit and the turn should be read again with a wider page.
 */
export function pageCutTurnStart<Entry extends TimelineEntryLike>(
  pageEntries: readonly Entry[],
  entries: readonly Entry[],
  limit: number,
): boolean {
  if (entries.length === 0) return false;
  return pageEntries.length >= limit && pageEntries[0] === entries[0];
}
