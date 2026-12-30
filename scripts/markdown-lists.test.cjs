const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');
const { EditorState } = require('@codemirror/state');

function loadModule(file) {
  const filename = path.resolve(__dirname, '..', file);
  const code = buildSync({
    entryPoints: [filename],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: ['obsidian', '@codemirror/*', '@lezer/*'],
  }).outputFiles[0].text;
  const loaded = new Module(filename, module);
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = loaded.require.bind(loaded);
  loaded.require = id => (id === 'obsidian' ? {} : original(id));
  loaded._compile(code, filename);
  return loaded.exports;
}

const { parseMarkdownListLine, markdownLists } = loadModule('src/markdown-lists.ts');
const {
  DEFAULT_SETTINGS,
  buildEntryLine,
  parseJournalEntries,
  replaceEntryTextInSection,
  splitMarkdownBlocks,
  stripAttachmentEmbeds,
} = loadModule('src/section.ts');

function createState(doc, anchor = doc.length) {
  return EditorState.create({
    doc,
    selection: { anchor },
    extensions: [markdownLists({ handleRawNewlineFallback: true })],
  });
}

function typeNewline(state, userEvent = 'input.type') {
  const sel = state.selection.main;
  return state.update({
    changes: { from: sel.from, to: sel.to, insert: '\n' },
    userEvent,
  }).state;
}

test('parseMarkdownListLine parses unordered and ordered lists and rejects non-lists', () => {
  assert.deepEqual(parseMarkdownListLine('- item'), {
    kind: 'bullet',
    indent: '',
    indentWidth: 0,
    depth: 0,
    marker: '-',
    orderedNumber: null,
    space: ' ',
    prefixLength: 2,
    content: 'item',
  });
  assert.equal(parseMarkdownListLine('  * nested').depth, 1);
  assert.equal(parseMarkdownListLine('\t+ tab nested').indentWidth, 2);
  assert.equal(parseMarkdownListLine('          12. deep').depth, 4);
  assert.equal(parseMarkdownListLine('12. twelve').orderedNumber, 12);
  assert.equal(parseMarkdownListLine('-text'), null);
  assert.equal(parseMarkdownListLine('---'), null);
  assert.equal(parseMarkdownListLine('1.2'), null);
  assert.equal(parseMarkdownListLine('12345. too long'), null);
});

test('markdownLists raw newline fallback continues, splits, outdents, exits, and skips fenced/pasted newlines', () => {
  let state = createState('- first');
  state = typeNewline(state);
  assert.equal(state.doc.toString(), '- first\n- ');
  assert.equal(state.selection.main.head, 10);

  state = createState('1. first');
  state = typeNewline(state);
  assert.equal(state.doc.toString(), '1. first\n2. ');

  state = createState('- hello world', 8);
  state = typeNewline(state);
  assert.equal(state.doc.toString(), '- hello \n- world');

  state = createState('1. parent\n  - child\n  - ');
  state = typeNewline(state);
  assert.equal(state.doc.toString(), '1. parent\n  - child\n2. ');

  state = createState('- parent\n  - ');
  state = typeNewline(state);
  assert.equal(state.doc.toString(), '- parent\n- ');
  state = typeNewline(state);
  assert.equal(state.doc.toString(), '- parent\n');

  const fenced = createState('```md\n- inside\n```', '```md\n- inside'.length);
  assert.equal(typeNewline(fenced).doc.toString(), '```md\n- inside\n\n```');

  const pasted = createState('- item');
  assert.equal(typeNewline(pasted, 'input.paste').doc.toString(), '- item\n');
});

test('section helpers preserve historical entries and round-trip nested list indentation', () => {
  assert.equal(buildEntryLine('第一行\n第二行', '16:05'), '- 16:05 第一行  \n  第二行');
  assert.equal(buildEntryLine('  single line  ', '16:05'), '- 16:05 single line');

  const saved = buildEntryLine('买菜\n- 蔬菜\n\t- 番茄\n    - 小番茄\n\n备注', '16:05');
  assert.equal(
    saved,
    '- 16:05 买菜  \n  - 蔬菜  \n    - 番茄  \n      - 小番茄\n\n  备注',
  );

  const parsed = parseJournalEntries(saved, DEFAULT_SETTINGS.timestampPattern);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].text, '买菜  \n- 蔬菜  \n  - 番茄  \n    - 小番茄\n\n备注');

  const withEmbed = `${parsed[0].text}\n  ![[Daily Note/attachments/photo.jpg]]`;
  const loaded = stripAttachmentEmbeds(withEmbed);
  assert.equal(loaded, '买菜\n- 蔬菜\n  - 番茄\n    - 小番茄\n\n备注');
  assert.equal(buildEntryLine(loaded, '16:05'), saved);

  const tabHistory = '- 09:00 旧记录\n\t- 子项';
  const tabParsed = parseJournalEntries(tabHistory, DEFAULT_SETTINGS.timestampPattern);
  assert.equal(tabParsed[0].text, '旧记录\n- 子项');

  const doc = [
    '## Memo',
    '- 09:00 历史条目  ',
    '  第二行',
    '- 10:00 待编辑',
    '  - 子项',
    '',
  ].join('\n');
  const updated = replaceEntryTextInSection(
    doc,
    DEFAULT_SETTINGS,
    2,
    '10:00',
    '待编辑\n- 子项\n  - 孙项',
  );
  assert.ok(updated.startsWith('## Memo\n- 09:00 历史条目  \n  第二行\n'));
  assert.ok(updated.includes('- 10:00 待编辑  \n  - 子项  \n    - 孙项'));
});

test('parseMarkdownListLine parses task lists and rejects malformed task syntax', () => {
  assert.deepEqual(parseMarkdownListLine('- [ ] todo'), {
    kind: 'task',
    indent: '',
    indentWidth: 0,
    depth: 0,
    marker: '-',
    orderedNumber: null,
    space: ' ',
    prefixLength: 6,
    content: 'todo',
    taskChecked: false,
  });
  const checked = parseMarkdownListLine('  * [X] done');
  assert.equal(checked.kind, 'task');
  assert.equal(checked.depth, 1);
  assert.equal(checked.taskChecked, true);
  assert.equal(checked.prefixLength, 8);
  assert.equal(checked.content, 'done');

  const noSpace = parseMarkdownListLine('- [ ]no-space');
  assert.equal(noSpace.kind, 'bullet');
});

test('task list raw newline fallback continues unchecked, outdents, exits, and preserves mobile outdent backspace', () => {
  let state = createState('- [x] done');
  state = typeNewline(state);
  assert.equal(state.doc.toString(), '- [x] done\n- [ ] ');
  assert.equal(state.selection.main.head, 17);

  state = createState('- [ ] parent\n  - [ ] ');
  state = typeNewline(state);
  assert.equal(state.doc.toString(), '- [ ] parent\n- [ ] ');
  state = typeNewline(state);
  assert.equal(state.doc.toString(), '- [ ] parent\n');

  // Mobile atomic prefix deletion on indented task/bullet item outdents instead of erasing prefix outright.
  const nestedTask = createState('- [ ] parent\n  - [x] child');
  const outdentedTask = nestedTask.update({
    changes: { from: 13, to: 21, insert: '' },
    userEvent: 'delete.backward',
  }).state;
  assert.equal(outdentedTask.doc.toString(), '- [ ] parent\n- [ ] child');

  const nestedBullet = createState('- parent\n  - child');
  const outdentedBullet = nestedBullet.update({
    changes: { from: 9, to: 13, insert: '' },
    userEvent: 'delete.backward',
  }).state;
  assert.equal(outdentedBullet.doc.toString(), '- parent\n- child');
});

test('section helpers keep fenced code blocks clean without soft breaks and split quote continuations', () => {
  const input = [
    '说明',
    '```js',
    'const a = 1;',
    '',
    'const b = 2;',
    '```',
    '结束',
  ].join('\n');
  const saved = buildEntryLine(input, '18:00');
  assert.equal(
    saved,
    [
      '- 18:00 说明  ',
      '  ```js',
      '  const a = 1;',
      '',
      '  const b = 2;',
      '  ```',
      '  结束',
    ].join('\n'),
  );
  const parsed = parseJournalEntries(saved, DEFAULT_SETTINGS.timestampPattern);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].text, '说明  \n```js\nconst a = 1;\n\nconst b = 2;\n```\n结束');

  assert.deepEqual(
    splitMarkdownBlocks('> 第一句\n> 第二句\n普通段落'),
    ['> 第一句\n> 第二句', '普通段落'],
  );
  assert.deepEqual(
    splitMarkdownBlocks('- 列表项\n> 引用\n正文'),
    ['- 列表项', '> 引用', '正文'],
  );
});
