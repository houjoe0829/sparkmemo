const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const Module = require('node:module');
const path = require('node:path');

const filename = path.resolve(__dirname, '../src/cli.ts');
const m = new Module(filename, module);
m._compile(
  buildSync({
    entryPoints: [filename],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    external: ['obsidian'],
  }).outputFiles[0].text,
  filename,
);

const {
  SPARK_MEMO_CLI_COMMANDS,
  registerSparkMemoCliWithDeps,
  extractTags,
  formatBodyWithTags,
} = m.exports;

const settings = {
  targetHeading: 'Memo',
  headingLevel: 2,
  timestampPattern: '\\d{2}:\\d{2}',
};

function makeDeps(initialFiles = {}, opts = {}) {
  const files = new Map(Object.entries(initialFiles));
  const handlers = new Map();

  function makeRef(notePath) {
    const fileName = notePath.split('/').pop();
    const date = fileName.replace(/\.md$/, '');
    return { date, path: notePath, basename: date };
  }

  const deps = {
    getSettings: () => settings,
    isDailyNotesEnabled: () => opts.dailyNotesEnabled ?? true,
    todayIso: () => '2027-01-01',
    nowTime: () => '14:30',
    listDailyNotes: () => Array.from(files.keys()).map(makeRef),
    getDailyNoteByDate: date => {
      const p = `Daily Note/${date}.md`;
      return files.has(p) ? makeRef(p) : null;
    },
    getDailyNoteByPath: p => (files.has(p) ? makeRef(p) : null),
    ensureDailyNote: async date => {
      const p = `Daily Note/${date}.md`;
      if (!files.has(p)) files.set(p, '');
      return makeRef(p);
    },
    readNote: async p => {
      if (!files.has(p)) throw new Error(`missing ${p}`);
      return files.get(p);
    },
    processNote: async (p, updater) => {
      const current = files.get(p) ?? '';
      const next = updater(current);
      files.set(p, next);
      return next;
    },
    registerCliHandler: (command, description, flags, handler) => {
      handlers.set(command, { description, flags, handler });
    },
  };

  async function call(command, params = {}) {
    const entry = handlers.get(command);
    assert.ok(entry, `missing command ${command}`);
    return JSON.parse(await entry.handler(params));
  }

  return { deps, files, handlers, call };
}

test('extractTags and formatBodyWithTags deduplicate tags cleanly', () => {
  assert.deepEqual(extractTags('Hello #idea #AI-assisted #idea'), ['idea', 'AI-assisted']);
  assert.equal(
    formatBodyWithTags('#idea 已有标签', 'idea, reading'),
    '#reading #idea 已有标签',
  );
});

test('registerSparkMemoCliWithDeps skips safely when registerCliHandler is missing', () => {
  const { deps } = makeDeps();
  delete deps.registerCliHandler;
  assert.doesNotThrow(() => registerSparkMemoCliWithDeps(deps));
});

test('list and search return structured memo entries with tags and thread meta', async () => {
  const { deps, handlers, call } = makeDeps({
    'Daily Note/2026-12-31.md': '\n## Memo\n- 09:15 #AI-assisted 第一条记录 ^sm-aaa111\n- 21:00 #随想 晚间想法\n',
    'Daily Note/2027-01-01.md': '\n## Memo\n- 10:00 #AI-assisted 追记内容 [[2026-12-31#^sm-aaa111|↩]]\n',
  });
  registerSparkMemoCliWithDeps(deps);
  assert.deepEqual(Array.from(handlers.keys()), Object.values(SPARK_MEMO_CLI_COMMANDS));

  const todayList = await call(SPARK_MEMO_CLI_COMMANDS.list);
  assert.equal(todayList.ok, true);
  assert.equal(todayList.count, 1);
  assert.equal(todayList.entries[0].followUpTarget.blockId, 'sm-aaa111');

  const rangeList = await call(SPARK_MEMO_CLI_COMMANDS.list, {
    from: '2026-12-31',
    to: '2027-01-01',
    tag: '#AI-assisted',
  });
  assert.equal(rangeList.count, 2);

  const searchRes = await call(SPARK_MEMO_CLI_COMMANDS.search, { query: '晚间' });
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.count, 1);
  assert.equal(searchRes.entries[0].date, '2026-12-31');
});

test('add creates missing daily note and memo section with multiline indentation', async () => {
  const { deps, files, call } = makeDeps();
  registerSparkMemoCliWithDeps(deps);

  const res = await call(SPARK_MEMO_CLI_COMMANDS.add, {
    text: '第一行\n第二行',
    tags: 'AI-assisted',
    date: '2027-01-02',
    time: '08:15',
  });
  assert.equal(res.ok, true);
  assert.equal(res.path, 'Daily Note/2027-01-02.md');
  assert.equal(res.time, '08:15');
  const content = files.get('Daily Note/2027-01-02.md');
  assert.match(content, /## Memo/);
  assert.match(content, /- 08:15 #AI-assisted 第一行/);
  assert.match(content, /\n {2}第二行/);
});

test('reply ensures block id on root entry, reuses existing id, and reports ambiguity', async () => {
  const { deps, files, call } = makeDeps({
    'Daily Note/2026-12-30.md': '\n## Memo\n- 10:00 无块标识的原始记录\n',
    'Daily Note/2026-12-31.md': '\n## Memo\n- 09:00 第一条\n- 09:00 第二条\n',
  });
  registerSparkMemoCliWithDeps(deps);

  const reply1 = await call(SPARK_MEMO_CLI_COMMANDS.reply, {
    targetDate: '2026-12-30',
    targetTime: '10:00',
    text: '第一次追记',
    tags: 'AI-assisted',
  });
  assert.equal(reply1.ok, true);
  assert.match(reply1.targetBlockId, /^sm-[a-z0-9]+$/);
  const rootContent = files.get('Daily Note/2026-12-30.md');
  assert.ok(rootContent.includes(`^${reply1.targetBlockId}`));
  const replyContent = files.get('Daily Note/2027-01-01.md');
  assert.ok(replyContent.includes(`[[2026-12-30#^${reply1.targetBlockId}|↩]]`));

  const reply2 = await call(SPARK_MEMO_CLI_COMMANDS.reply, {
    targetBlockId: reply1.targetBlockId,
    text: '第二次追记',
  });
  assert.equal(reply2.ok, true);
  assert.equal(reply2.targetBlockId, reply1.targetBlockId);

  const ambiguous = await call(SPARK_MEMO_CLI_COMMANDS.reply, {
    targetDate: '2026-12-31',
    targetTime: '09:00',
    text: '应该报错',
  });
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.error, /匹配到 2 条 Memo/);
});
