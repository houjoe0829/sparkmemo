const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const Module = require('node:module');
const path = require('node:path');

const filename = path.resolve(__dirname, '../src/threads.ts');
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
  extractThreadMetadata,
  appendThreadMetadataToText,
  generateBlockId,
  collectBlockIdsInDocument,
  ensureEntryBlockIdInSection,
  isEntryAlreadyLinkedInThread,
  attachFollowUpToEntryInSection,
  buildThreadIndex,
  makeThreadEntryKey,
  makeThreadKey,
} = m.exports;

const settings = {
  targetHeading: 'Memo',
  headingLevel: 2,
  timestampPattern: '\\d{2}:\\d{2}',
};

test('extractThreadMetadata strips trailing block ID and follow-up backlink without touching ordinary links', () => {
  const plain = 'Ordinary note referencing [[2026-01-01#^abc123]] in text';
  assert.deepEqual(extractThreadMetadata(plain), {
    cleanText: plain,
    blockId: null,
    followUpTarget: null,
  });

  const root = extractThreadMetadata('Initial thought [北京](geo:39.9,116.4) ^sm-a1b2c3');
  assert.deepEqual(root, {
    cleanText: 'Initial thought [北京](geo:39.9,116.4)',
    blockId: 'sm-a1b2c3',
    followUpTarget: null,
  });

  const followUp = extractThreadMetadata('Later update\n![[photo.png]] [[2026-03-01#^sm-a1b2c3|↩]]');
  assert.deepEqual(followUp, {
    cleanText: 'Later update\n![[photo.png]]',
    blockId: null,
    followUpTarget: { linkText: '2026-03-01', blockId: 'sm-a1b2c3' },
  });

  const both = extractThreadMetadata('Second step [[2026-03-01#^sm-a1b2c3|↩]] ^sm-z9y8x7');
  assert.deepEqual(both, {
    cleanText: 'Second step',
    blockId: 'sm-z9y8x7',
    followUpTarget: { linkText: '2026-03-01', blockId: 'sm-a1b2c3' },
  });

  const mdLink = extractThreadMetadata('Markdown fallback\n[↩](2026-03-01#^sm-md0001)');
  assert.deepEqual(mdLink, {
    cleanText: 'Markdown fallback',
    blockId: null,
    followUpTarget: { linkText: '2026-03-01', blockId: 'sm-md0001' },
  });

  const fenced = extractThreadMetadata('Code:\n```\nconst x = 1;\n```\n[[2026-03-01#^sm-code11|↩]] ^sm-end222');
  assert.deepEqual(fenced, {
    cleanText: 'Code:\n```\nconst x = 1;\n```',
    blockId: 'sm-end222',
    followUpTarget: { linkText: '2026-03-01', blockId: 'sm-code11' },
  });
});

test('appendThreadMetadataToText always places block ID last and breaks out of fenced code blocks', () => {
  assert.equal(
    appendThreadMetadataToText('Body text', {
      followUpTarget: { linkText: '2026-03-01', blockId: 'sm-root11' },
      blockId: 'sm-self22',
    }),
    'Body text [[2026-03-01#^sm-root11|↩]] ^sm-self22',
  );

  assert.equal(
    appendThreadMetadataToText('```js\nconsole.log(1)\n```', {
      followUpTarget: { linkText: '2026-03-01', blockId: 'sm-root11' },
    }),
    '```js\nconsole.log(1)\n```\n[[2026-03-01#^sm-root11|↩]]',
  );

  assert.equal(
    appendThreadMetadataToText('', {
      followUpTarget: { linkText: '2026-03-01', blockId: 'sm-root11' },
    }),
    '[[2026-03-01#^sm-root11|↩]]',
  );
});

test('generateBlockId avoids collisions with existing document block IDs', () => {
  const existing = collectBlockIdsInDocument('## Memo\n- 09:00 First ^sm-aaaaaa\n- 10:00 Second ^other1');
  assert.ok(existing.has('sm-aaaaaa'));
  assert.ok(existing.has('other1'));

  let calls = 0;
  const id = generateBlockId(existing, () => (calls++ < 6 ? 0 : 0.1));
  assert.notEqual(id, 'sm-aaaaaa');
  assert.match(id, /^sm-[a-z0-9]{6}$/);
});

test('ensureEntryBlockIdInSection appends, reuses, and handles fenced code and multiline entries', () => {
  const single = '## Memo\n- 09:00 Root thought\n- 10:00 Other\n';
  const ensured1 = ensureEntryBlockIdInSection(single, settings, 0, () => 0);
  assert.equal(ensured1.changed, true);
  assert.equal(ensured1.blockId, 'sm-aaaaaa');
  assert.equal(ensured1.content, '## Memo\n- 09:00 Root thought ^sm-aaaaaa\n- 10:00 Other\n');

  const reused = ensureEntryBlockIdInSection(ensured1.content, settings, 0, () => 0.5);
  assert.equal(reused.changed, false);
  assert.equal(reused.blockId, 'sm-aaaaaa');
  assert.equal(reused.content, ensured1.content);

  const multiline = '## Memo\n- 09:00 First line  \n  Second line\n- 10:00 Next\n';
  const ensuredMulti = ensureEntryBlockIdInSection(multiline, settings, 0, () => 0);
  assert.equal(ensuredMulti.changed, true);
  assert.equal(
    ensuredMulti.content,
    '## Memo\n- 09:00 First line  \n  Second line ^sm-aaaaaa\n- 10:00 Next\n',
  );

  const fenced = '## Memo\n- 09:00 Snippet  \n  ```js  \n  const a = 1  \n  ```\n- 10:00 Next\n';
  const ensuredFence = ensureEntryBlockIdInSection(fenced, settings, 0, () => 0);
  assert.equal(ensuredFence.changed, true);
  assert.equal(
    ensuredFence.content,
    '## Memo\n- 09:00 Snippet  \n  ```js  \n  const a = 1  \n  ```\n  ^sm-aaaaaa\n- 10:00 Next\n',
  );

  const invalid = ensureEntryBlockIdInSection(single, settings, 99, () => 0);
  assert.equal(invalid.changed, false);
  assert.equal(invalid.blockId, null);
});

test('buildThreadIndex builds flat chronological threads, skips lone IDs, tolerates orphans, and avoids self loops', () => {
  const days = [
    {
      filePath: 'Daily/2026-03-01.md',
      dateKey: '2026-03-01',
      entries: [
        { timestamp: '09:00', text: 'A root thought ^sm-root01', lineIndex: 0 },
        { timestamp: '11:00', text: 'Unfollowed ID ^sm-lone01', lineIndex: 1 },
        { timestamp: '12:00', text: 'Self loop [[2026-03-01#^sm-self01|↩]] ^sm-self01', lineIndex: 2 },
      ],
    },
    {
      filePath: 'Daily/2026-06-15.md',
      dateKey: '2026-06-15',
      entries: [
        { timestamp: '20:00', text: 'C third [[2026-03-01#^sm-root01|↩]]', lineIndex: 4 },
        { timestamp: '10:00', text: 'B second [[2026-03-01#^sm-root01|↩]]', lineIndex: 1 },
      ],
    },
    {
      filePath: 'Daily/2026-07-01.md',
      dateKey: '2026-07-01',
      entries: [
        { timestamp: '08:00', text: 'Orphan follow-up [[2025-01-01#^sm-gone01|↩]]', lineIndex: 0 },
      ],
    },
  ];

  const resolve = linkText => `Daily/${linkText}.md`;
  const index = buildThreadIndex(days, resolve);
  const rootKey = makeThreadKey('Daily/2026-03-01.md', 'sm-root01');
  const orphanKey = makeThreadKey('Daily/2025-01-01.md', 'sm-gone01');

  assert.equal(index.threads.size, 2);
  assert.ok(!index.threads.has(makeThreadKey('Daily/2026-03-01.md', 'sm-lone01')));
  assert.ok(!index.threads.has(makeThreadKey('Daily/2026-03-01.md', 'sm-self01')));

  const group = index.threads.get(rootKey);
  assert.equal(group.root.isRoot, true);
  assert.deepEqual(
    group.items.map(i => i.meta.cleanText),
    ['A root thought', 'B second', 'C third'],
  );
  assert.equal(index.entryToThreadKey.get(makeThreadEntryKey('Daily/2026-03-01.md', 0)), rootKey);
  assert.equal(index.entryToThreadKey.get(makeThreadEntryKey('Daily/2026-06-15.md', 1)), rootKey);
  assert.equal(index.entryToThreadKey.get(makeThreadEntryKey('Daily/2026-06-15.md', 4)), rootKey);
  assert.equal(index.entryToThreadKey.get(makeThreadEntryKey('Daily/2026-03-01.md', 1)), undefined);

  const orphan = index.threads.get(orphanKey);
  assert.equal(orphan.root, null);
  assert.equal(orphan.items.length, 1);
  assert.equal(orphan.items[0].meta.cleanText, 'Orphan follow-up');
});

test('attachFollowUpToEntryInSection appends backlink safely and preserves block ID order', () => {
  const target = { linkText: '2026-03-01', blockId: 'sm-root01' };

  const single = '## Memo\n- 09:00 Plain thought\n* 10:00 Next item\n';
  const r1 = attachFollowUpToEntryInSection(single, settings, 0, target);
  assert.equal(r1.changed, true);
  assert.equal(
    r1.content,
    '## Memo\n- 09:00 Plain thought [[2026-03-01#^sm-root01|↩]]\n* 10:00 Next item\n',
  );

  const multiline = '## Memo\n- 09:00 Line one  \n  Line two\n\n- 10:00 Next\n';
  const r2 = attachFollowUpToEntryInSection(multiline, settings, 0, target);
  assert.equal(r2.changed, true);
  assert.equal(
    r2.content,
    '## Memo\n- 09:00 Line one  \n  Line two [[2026-03-01#^sm-root01|↩]]\n\n- 10:00 Next\n',
  );

  const withInlineId = '## Memo\n- 09:00 Has custom ID ^user-99\n';
  const r3 = attachFollowUpToEntryInSection(withInlineId, settings, 0, target);
  assert.equal(r3.changed, true);
  assert.equal(
    r3.content,
    '## Memo\n- 09:00 Has custom ID [[2026-03-01#^sm-root01|↩]] ^user-99\n',
  );

  const fencedWithStandaloneId = '## Memo\n- 09:00 Code\n  ```\n  const x = 1\n  ```\n  ^user-code\n- 10:00 After\n';
  const r4 = attachFollowUpToEntryInSection(fencedWithStandaloneId, settings, 0, target);
  assert.equal(r4.changed, true);
  assert.equal(
    r4.content,
    '## Memo\n- 09:00 Code\n  ```\n  const x = 1\n  ```\n  [[2026-03-01#^sm-root01|↩]] ^user-code\n- 10:00 After\n',
  );

  const fencedPlain = '## Memo\n- 09:00 Code\n  ```\n  const x = 1\n  ```\n- 10:00 After\n';
  const r5 = attachFollowUpToEntryInSection(fencedPlain, settings, 0, target);
  assert.equal(r5.changed, true);
  assert.equal(
    r5.content,
    '## Memo\n- 09:00 Code\n  ```\n  const x = 1\n  ```\n  [[2026-03-01#^sm-root01|↩]]\n- 10:00 After\n',
  );

  const alreadyWiki = '## Memo\n- 09:00 Already linked [[2025-01-01#^sm-old111|↩]]\n';
  assert.deepEqual(attachFollowUpToEntryInSection(alreadyWiki, settings, 0, target), {
    content: alreadyWiki,
    changed: false,
    reason: 'already-linked',
  });

  const alreadyMd = '## Memo\n- 09:00 Already md [↩](2025-01-01#^sm-old222)\n';
  assert.deepEqual(attachFollowUpToEntryInSection(alreadyMd, settings, 0, target), {
    content: alreadyMd,
    changed: false,
    reason: 'already-linked',
  });

  assert.deepEqual(attachFollowUpToEntryInSection('## Other\n- 09:00 Hi\n', settings, 0, target), {
    content: '## Other\n- 09:00 Hi\n',
    changed: false,
    reason: 'missing-section',
  });

  assert.deepEqual(attachFollowUpToEntryInSection(single, settings, 99, target), {
    content: single,
    changed: false,
    reason: 'invalid-line',
  });
});

test('isEntryAlreadyLinkedInThread distinguishes thread members from lone block IDs and plain entries', () => {
  const days = [
    {
      filePath: 'Daily/2026-03-01.md',
      dateKey: '2026-03-01',
      entries: [
        { timestamp: '09:00', text: 'Root ^sm-root01', lineIndex: 0 },
        { timestamp: '10:00', text: 'Lone ID ^sm-lone01', lineIndex: 1 },
        { timestamp: '11:00', text: 'Plain memo', lineIndex: 2 },
      ],
    },
    {
      filePath: 'Daily/2026-03-02.md',
      dateKey: '2026-03-02',
      entries: [
        { timestamp: '12:00', text: 'Follow [[2026-03-01#^sm-root01|↩]]', lineIndex: 0 },
      ],
    },
  ];
  const index = buildThreadIndex(days, linkText => `Daily/${linkText}.md`);

  assert.equal(isEntryAlreadyLinkedInThread(index, 'Daily/2026-03-01.md', 0, extractThreadMetadata('Root ^sm-root01')), true);
  assert.equal(isEntryAlreadyLinkedInThread(index, 'Daily/2026-03-02.md', 0, extractThreadMetadata('Follow [[2026-03-01#^sm-root01|↩]]')), true);
  assert.equal(isEntryAlreadyLinkedInThread(index, 'Daily/2026-03-01.md', 1, extractThreadMetadata('Lone ID ^sm-lone01')), false);
  assert.equal(isEntryAlreadyLinkedInThread(index, 'Daily/2026-03-01.md', 2, extractThreadMetadata('Plain memo')), false);
  assert.equal(isEntryAlreadyLinkedInThread(null, 'Daily/2026-03-02.md', 0, extractThreadMetadata('Follow [[2026-03-01#^sm-root01|↩]]')), true);
});
