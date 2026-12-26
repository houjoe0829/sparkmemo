const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const Module = require('node:module');
const path = require('node:path');
const moment = require('moment');

const filename = path.resolve(__dirname, '../src/search-rewind.ts');
const m = new Module(filename, module);
m._compile(
  buildSync({
    entryPoints: [filename],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
  }).outputFiles[0].text,
  filename,
);

const {
  isOnThisDay,
  selectOnThisDayItems,
  buildRandomDayQueue,
  recordRecentRandomKey,
  sortEntriesChronologically,
  pickRandomEntry,
  findMatchingEntry,
} = m.exports;

test('isOnThisDay matches same month/day in earlier years and treats leap day strictly', () => {
  const today = moment('2026-12-26');
  assert.equal(isOnThisDay(moment('2025-12-26'), today), true);
  assert.equal(isOnThisDay(moment('2021-12-26'), today), true);
  assert.equal(isOnThisDay(moment('2026-12-26'), today), false);
  assert.equal(isOnThisDay(moment('2027-12-26'), today), false);
  assert.equal(isOnThisDay(moment('2025-12-25'), today), false);

  const leapToday = moment('2024-02-29');
  assert.equal(isOnThisDay(moment('2020-02-29'), leapToday), true);
  assert.equal(isOnThisDay(moment('2023-02-28'), leapToday), false);
  assert.equal(isOnThisDay(moment('2023-03-01'), leapToday), false);
  assert.equal(isOnThisDay(moment('2020-02-29'), moment('2026-02-28')), false);
});

test('selectOnThisDayItems returns matching prior-year items ordered newest year first', () => {
  const today = moment('2026-12-26');
  const items = [
    { key: '2026', date: moment('2026-12-26') },
    { key: '2022', date: moment('2022-12-26') },
    { key: 'other', date: moment('2025-12-25') },
    { key: '2025', date: moment('2025-12-26') },
    { key: '2024', date: moment('2024-12-26') },
  ];
  const result = selectOnThisDayItems(items, today, item => item.date);
  assert.deepEqual(result.map(item => item.key), ['2025', '2024', '2022']);
});

test('buildRandomDayQueue excludes today, future, and excludedKeys while prioritizing 7+ days ago and avoiding recent/current keys', () => {
  const today = moment('2026-12-26');
  const items = [
    { key: 'future', date: moment('2026-12-27') },
    { key: 'today', date: moment('2026-12-26') },
    { key: 'otd-2025', date: moment('2025-12-26') },
    { key: 'recent-fallback', date: moment('2026-12-23') },
    { key: 'fresh-fallback', date: moment('2026-12-24') },
    { key: 'current-fallback', date: moment('2026-12-25') },
    { key: 'boundary-7d', date: moment('2026-12-19') },
    { key: 'primary-recent', date: moment('2026-11-01') },
    { key: 'primary-current', date: moment('2026-10-01') },
    { key: 'primary-fresh', date: moment('2026-09-01') },
  ];

  // Deterministic rng returning 0.99 leaves Fisher-Yates order unchanged (swaps i with i)
  const queue = buildRandomDayQueue(items, today, {
    excludedKeys: new Set(['otd-2025']),
    recentKeys: ['primary-recent', 'recent-fallback'],
    currentKey: 'primary-current',
    getDate: item => item.date,
    getKey: item => item.key,
    rng: () => 0.99,
  });

  // Note: current-fallback !== currentKey so it joins fallbackFresh
  assert.deepEqual(queue.map(item => item.key), [
    'boundary-7d',
    'primary-fresh',
    'primary-recent',
    'fresh-fallback',
    'current-fallback',
    'recent-fallback',
    'primary-current',
  ]);
});

test('buildRandomDayQueue keeps single eligible day as fallback when it is currentKey', () => {
  const today = moment('2026-12-26');
  const queue = buildRandomDayQueue(
    [{ key: 'only-day', date: moment('2026-12-01') }],
    today,
    {
      excludedKeys: new Set(),
      recentKeys: ['only-day'],
      currentKey: 'only-day',
      getDate: item => item.date,
      getKey: item => item.key,
      rng: () => 0,
    },
  );
  assert.deepEqual(queue.map(item => item.key), ['only-day']);
});

test('recordRecentRandomKey deduplicates, appends newest, and caps length', () => {
  assert.deepEqual(recordRecentRandomKey([], 'a'), ['a']);
  assert.deepEqual(recordRecentRandomKey(['a', 'b', 'c'], 'b'), ['a', 'c', 'b']);
  assert.deepEqual(recordRecentRandomKey(['1', '2', '3', '4', '5'], '6'), ['2', '3', '4', '5', '6']);
  assert.deepEqual(recordRecentRandomKey(['1', '2', '3', '4', '5'], '2', 5), ['1', '3', '4', '5', '2']);
  assert.deepEqual(recordRecentRandomKey(['1', '2'], '3', 0), []);
});

test('sortEntriesChronologically orders entries ascending by timestamp and lineIndex without mutating input', () => {
  const entries = [
    { timestamp: '21:30', text: 'night', lineIndex: 5 },
    { timestamp: '09:00', text: 'second-morning', lineIndex: 3 },
    { timestamp: '09:00', text: 'first-morning', lineIndex: 1 },
    { timestamp: '14:15', text: 'afternoon', lineIndex: 4 },
  ];
  const sorted = sortEntriesChronologically(entries);
  assert.deepEqual(sorted.map(e => e.text), [
    'first-morning',
    'second-morning',
    'afternoon',
    'night',
  ]);
  assert.deepEqual(entries.map(e => e.text), [
    'night',
    'second-morning',
    'first-morning',
    'afternoon',
  ]);
});

test('pickRandomEntry avoids avoidEntry when multiple entries exist and handles single/empty pools', () => {
  assert.equal(pickRandomEntry([], null), null);
  const only = { timestamp: '09:00', text: 'only', lineIndex: 1 };
  assert.deepEqual(pickRandomEntry([only], only, () => 0), only);
  const a = { timestamp: '09:00', text: 'a', lineIndex: 1 };
  const b = { timestamp: '10:00', text: 'b', lineIndex: 2 };
  assert.deepEqual(pickRandomEntry([a, b], a, () => 0), b);
  assert.deepEqual(pickRandomEntry([a, b], b, () => 0), a);
});

test('findMatchingEntry prefers exact lineIndex match and falls back to timestamp and text', () => {
  const first = { timestamp: '09:00', text: 'same', lineIndex: 1 };
  const shifted = { timestamp: '09:00', text: 'same', lineIndex: 5 };
  const other = { timestamp: '10:00', text: 'other', lineIndex: 2 };
  assert.equal(findMatchingEntry([other, shifted, first], first), first);
  assert.equal(findMatchingEntry([other, shifted], first), shifted);
  assert.equal(findMatchingEntry([other], first), null);
});
