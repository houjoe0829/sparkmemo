const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const Module = require('node:module');
const path = require('node:path');

const filename = path.resolve(__dirname, '../src/section.ts');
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
  DEFAULT_SETTINGS,
  MAX_RECENT_TAGS,
  normalizeRecentTags,
  recordRecentTags,
  rewriteRecentTags,
  rankEmptyQueryTagSuggestions,
} = m.exports;

test('DEFAULT_SETTINGS initializes recentTags as an empty array', () => {
  assert.deepEqual(DEFAULT_SETTINGS.recentTags, []);
});

test('normalizeRecentTags trims, prefixes #, deduplicates, and caps length', () => {
  assert.deepEqual(normalizeRecentTags(null), []);
  assert.deepEqual(normalizeRecentTags('not-an-array'), []);
  assert.deepEqual(
    normalizeRecentTags(['#生活', '旅行', '#生活', '', '   ', '#', 123, '美食/咖啡']),
    ['#生活', '#旅行', '#美食/咖啡'],
  );

  const many = Array.from({ length: MAX_RECENT_TAGS + 10 }, (_, i) => `#tag-${i}`);
  const normalized = normalizeRecentTags(many);
  assert.equal(normalized.length, MAX_RECENT_TAGS);
  assert.equal(normalized[0], '#tag-0');
  assert.equal(normalized[MAX_RECENT_TAGS - 1], `#tag-${MAX_RECENT_TAGS - 1}`);
});

test('recordRecentTags puts newly used tags first and keeps order without duplicates', () => {
  const step1 = recordRecentTags([], ['#旧照片', '#旅行']);
  assert.deepEqual(step1, ['#旧照片', '#旅行']);

  const step2 = recordRecentTags(step1, ['#日常', '#旅行']);
  assert.deepEqual(step2, ['#日常', '#旅行', '#旧照片']);

  const step3 = recordRecentTags(step2, []);
  assert.deepEqual(step3, ['#日常', '#旅行', '#旧照片']);

  const capped = recordRecentTags(['#a', '#b', '#c'], ['#d', '#e'], 4);
  assert.deepEqual(capped, ['#d', '#e', '#a', '#b']);
});

test('rewriteRecentTags updates renamed, merged, and deleted tags', () => {
  const existing = ['#旅游', '#美食', '#旅行/日本', '#日常'];

  // Rename #旅游 -> #旅行/日本 (merges into existing #旅行/日本, keeping most-recent position)
  const merged = rewriteRecentTags(existing, tag => (tag === '#旅游' ? '#旅行/日本' : tag));
  assert.deepEqual(merged, ['#旅行/日本', '#美食', '#日常']);

  // Delete #美食
  const deleted = rewriteRecentTags(existing, tag => (tag === '#美食' ? null : tag));
  assert.deepEqual(deleted, ['#旅游', '#旅行/日本', '#日常']);
});

test('rankEmptyQueryTagSuggestions prioritizes recentTags over timeline fallback and fills remaining slots', () => {
  // User just created a backfilled photo memo with #旧照片 (dated 2024),
  // while timeline fallback has 2026 tags first.
  const recent = ['#旧照片', '#已删除', '#旅行'];
  const fallback = ['#今天1', '#今天2', '#旅行', '#今天3', '#今天4', '#今天5', '#今天6', '#今天7', '#旧照片'];
  const valid = new Set(['#旧照片', '#旅行', '#今天1', '#今天2', '#今天3', '#今天4', '#今天5', '#今天6', '#今天7']);

  assert.deepEqual(
    rankEmptyQueryTagSuggestions(recent, fallback, valid, 8),
    ['#旧照片', '#旅行', '#今天1', '#今天2', '#今天3', '#今天4', '#今天5', '#今天6'],
  );
});

test('rankEmptyQueryTagSuggestions trusts recentTags while index is rebuilding (validTags = null)', () => {
  const recent = ['#刚新建的标签', '#旅行'];
  const fallback = ['#旅行', '#常用1', '#常用2'];

  assert.deepEqual(
    rankEmptyQueryTagSuggestions(recent, fallback, null, 8),
    ['#刚新建的标签', '#旅行', '#常用1', '#常用2'],
  );
});
