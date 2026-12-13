const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const Module = require('node:module');
const path = require('node:path');

const filename = path.resolve(__dirname, '../src/conflict-merge.ts');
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
  extractPrimaryBasenameFromConflict,
  planConflictMerge,
} = m.exports;

const settings = {
  targetHeading: 'Memo',
  headingLevel: 2,
  timestampPattern: '\\d{2}:\\d{2}',
};

test('extractPrimaryBasenameFromConflict recognizes iCloud conflict copy suffixes', () => {
  assert.equal(extractPrimaryBasenameFromConflict('2026-12-13 2'), '2026-12-13');
  assert.equal(extractPrimaryBasenameFromConflict('2026-12-13 3'), '2026-12-13');
  assert.equal(extractPrimaryBasenameFromConflict('2026-12-13 12'), '2026-12-13');
  assert.equal(extractPrimaryBasenameFromConflict('2026-12-13'), null);
  assert.equal(extractPrimaryBasenameFromConflict('2026-12-13 1'), null);
  assert.equal(extractPrimaryBasenameFromConflict('2026-12-13 0'), null);
  assert.equal(extractPrimaryBasenameFromConflict(' 2'), null);
});

test('planConflictMerge merges entries chronologically while preserving multi-line formatting', () => {
  const primary = [
    '---',
    'id: abc-123',
    '---',
    '',
    '## Memo',
    '- 07:41 #AI-assisted PayPal 通知',
    '  - 细节一',
    '- 09:10 吃早饭',
    '',
    '## Flow',
    '今天挺忙的',
  ].join('\n');

  const conflict = [
    '',
    '## Memo',
    '- 07:45 非常折腾的一晚上。  ',
    '  - 一直做梦  ',
    '  - 昨天真的头疼 #身体与健康',
    '- 06:30 早起喝水',
  ].join('\n');

  const plan = planConflictMerge(primary, conflict, settings);
  assert.equal(plan.canAutoMerge, true);
  assert.equal(plan.reason, 'ok');
  assert.equal(plan.addedCount, 2);
  assert.equal(plan.duplicateCount, 0);
  assert.equal(plan.changed, true);

  const expected = [
    '---',
    'id: abc-123',
    '---',
    '',
    '## Memo',
    '- 06:30 早起喝水',
    '- 07:41 #AI-assisted PayPal 通知',
    '  - 细节一',
    '- 07:45 非常折腾的一晚上。  ',
    '  - 一直做梦  ',
    '  - 昨天真的头疼 #身体与健康',
    '- 09:10 吃早饭',
    '',
    '## Flow',
    '今天挺忙的',
  ].join('\n');

  assert.equal(plan.mergedContent, expected);
});

test('planConflictMerge deduplicates identical entries and marks unchanged when nothing new', () => {
  const primary = '\n## Memo\n- 07:41 同一条记录\n';
  const conflict = '---\nid: dup\n---\n\n## Memo\n- 07:41 同一条记录  \n';

  const plan = planConflictMerge(primary, conflict, settings);
  assert.equal(plan.canAutoMerge, true);
  assert.equal(plan.addedCount, 0);
  assert.equal(plan.duplicateCount, 1);
  assert.equal(plan.changed, false);
});

test('planConflictMerge refuses auto-merge when conflict has content outside Memo section', () => {
  const primary = '\n## Memo\n- 07:41 主文件记录\n';
  const conflict = '\n## Memo\n- 07:45 冲突记录\n\n## Notes\n一段额外的笔记\n';

  const plan = planConflictMerge(primary, conflict, settings);
  assert.equal(plan.canAutoMerge, false);
  assert.equal(plan.reason, 'extra-content');
  assert.equal(plan.changed, false);
});

test('planConflictMerge refuses auto-merge when conflict Memo section has stray non-entry lines', () => {
  const primary = '\n## Memo\n- 07:41 主文件记录\n';
  const conflict = '\n## Memo\n这是一行没有时间戳的散落文字\n- 07:45 冲突记录\n';

  const plan = planConflictMerge(primary, conflict, settings);
  assert.equal(plan.canAutoMerge, false);
  assert.equal(plan.reason, 'non-entry-lines');
  assert.equal(plan.changed, false);
});

test('planConflictMerge creates Memo section in primary when absent', () => {
  const primary = '---\nid: only-frontmatter\n---\n';
  const conflict = '\n## Memo\n- 08:00 第一条\n';

  const plan = planConflictMerge(primary, conflict, settings);
  assert.equal(plan.canAutoMerge, true);
  assert.equal(plan.addedCount, 1);
  assert.equal(plan.changed, true);
  assert.equal(plan.mergedContent, '---\nid: only-frontmatter\n---\n\n## Memo\n- 08:00 第一条\n');
});
