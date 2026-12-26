import type { Moment } from 'moment';
import type { JournalEntry } from './section';

export interface RandomDayQueueOptions<T> {
  excludedKeys: Set<string>;
  recentKeys: string[];
  currentKey: string | null;
  getDate: (item: T) => Moment;
  getKey: (item: T) => string;
  minDaysAgo?: number;
  rng?: () => number;
}

/** True when `candidate` is the same calendar month/day in an earlier year (2/29 matches 2/29 only). */
export function isOnThisDay(candidate: Moment, today: Moment): boolean {
  return (
    candidate.year() < today.year() &&
    candidate.month() === today.month() &&
    candidate.date() === today.date()
  );
}

/** Filter items matching today's month/day in prior years, newest year first. */
export function selectOnThisDayItems<T>(
  items: T[],
  today: Moment,
  getDate: (item: T) => Moment,
): T[] {
  return items
    .filter(item => isOnThisDay(getDate(item), today))
    .sort((a, b) => getDate(b).year() - getDate(a).year());
}

function shuffleInPlace<T>(items: T[], rng: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

/**
 * Build a prioritized read queue for picking a random past day.
 *
 * Excludes today/future and any key in `excludedKeys` (e.g. displayed On This Day notes).
 * Prefers days at least `minDaysAgo` days old (default 7), falling back to 1..(minDaysAgo-1)
 * days ago only if older days yield no entries. Within each tier, avoids `recentKeys` and
 * keeps `currentKey` as a last resort so single-day vaults still render a result.
 */
export function buildRandomDayQueue<T>(
  items: T[],
  today: Moment,
  options: RandomDayQueueOptions<T>,
): T[] {
  const minDaysAgo = options.minDaysAgo ?? 7;
  const rng = options.rng ?? Math.random;
  const todayStart = today.clone().startOf('day');
  const recentSet = new Set(options.recentKeys);

  const primaryFresh: T[] = [];
  const primaryRecent: T[] = [];
  const primaryCurrent: T[] = [];
  const fallbackFresh: T[] = [];
  const fallbackRecent: T[] = [];
  const fallbackCurrent: T[] = [];

  for (const item of items) {
    const key = options.getKey(item);
    if (options.excludedKeys.has(key)) continue;

    const day = options.getDate(item).clone().startOf('day');
    if (!day.isBefore(todayStart, 'day')) continue;

    const isPrimary = todayStart.diff(day, 'days') >= minDaysAgo;
    const isCurrent = options.currentKey !== null && key === options.currentKey;
    const isRecent = recentSet.has(key);

    if (isPrimary) {
      if (isCurrent) primaryCurrent.push(item);
      else if (isRecent) primaryRecent.push(item);
      else primaryFresh.push(item);
    } else {
      if (isCurrent) fallbackCurrent.push(item);
      else if (isRecent) fallbackRecent.push(item);
      else fallbackFresh.push(item);
    }
  }

  return [
    ...shuffleInPlace(primaryFresh, rng),
    ...shuffleInPlace(primaryRecent, rng),
    ...shuffleInPlace(fallbackFresh, rng),
    ...shuffleInPlace(fallbackRecent, rng),
    ...shuffleInPlace(primaryCurrent, rng),
    ...shuffleInPlace(fallbackCurrent, rng),
  ];
}

/** Append `key` as most-recent, deduplicating and capping history length at `maxSize`. */
export function recordRecentRandomKey(
  recentKeys: string[],
  key: string,
  maxSize = 5,
): string[] {
  if (maxSize <= 0) return [];
  const next = recentKeys.filter(existing => existing !== key);
  next.push(key);
  return next.length > maxSize ? next.slice(next.length - maxSize) : next;
}

/** Sort a day's entries chronologically (timestamp ascending, then lineIndex ascending). */
export function sortEntriesChronologically(entries: JournalEntry[]): JournalEntry[] {
  return [...entries].sort((a, b) => {
    if (a.timestamp === b.timestamp) {
      return a.lineIndex - b.lineIndex;
    }
    return a.timestamp < b.timestamp ? -1 : 1;
  });
}

/** Pick one entry at random, avoiding `avoidEntry` when multiple entries exist. */
export function pickRandomEntry(
  entries: JournalEntry[],
  avoidEntry: Pick<JournalEntry, 'timestamp' | 'text' | 'lineIndex'> | null,
  rng: () => number = Math.random,
): JournalEntry | null {
  if (entries.length === 0) return null;
  const pool =
    avoidEntry && entries.length > 1
      ? entries.filter(
          e =>
            !(
              e.timestamp === avoidEntry.timestamp &&
              e.text === avoidEntry.text &&
              e.lineIndex === avoidEntry.lineIndex
            ),
        )
      : entries;
  const candidates = pool.length > 0 ? pool : entries;
  return candidates[Math.floor(rng() * candidates.length)] ?? null;
}

/** Locate an entry matching timestamp+text+lineIndex, falling back to timestamp+text. */
export function findMatchingEntry(
  entries: JournalEntry[],
  target: Pick<JournalEntry, 'timestamp' | 'text' | 'lineIndex'>,
): JournalEntry | null {
  return (
    entries.find(
      e =>
        e.timestamp === target.timestamp &&
        e.text === target.text &&
        e.lineIndex === target.lineIndex,
    ) ??
    entries.find(e => e.timestamp === target.timestamp && e.text === target.text) ??
    null
  );
}
