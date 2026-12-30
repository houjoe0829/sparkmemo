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

const { computeFormatCommand, markdownEditing } = loadModule('src/markdown-editing.ts');

function createState(doc, anchor, head = anchor) {
  return EditorState.create({
    doc,
    selection: { anchor, head },
    extensions: [markdownEditing()],
  });
}

function runFormat(state, action) {
  const edit = computeFormatCommand(state, action);
  assert.ok(edit, `expected edit for ${action}`);
  return state.update(edit).state;
}

test('computeFormatCommand toggles bold, italic, code, strike, highlight cleanly without confusing * and **', () => {
  // Bold wrap & unwrap (outside markers)
  let state = createState('hello world', 6, 11);
  state = runFormat(state, 'bold');
  assert.equal(state.doc.toString(), 'hello **world**');
  assert.equal(state.selection.main.from, 8);
  assert.equal(state.selection.main.to, 13);

  // Italic inside bold must NOT unwrap ** as *
  state = runFormat(state, 'italic');
  assert.equal(state.doc.toString(), 'hello ***world***');
  assert.equal(state.selection.main.from, 9);
  assert.equal(state.selection.main.to, 14);

  // Removing bold from ***world*** keeps *world*
  state = runFormat(state, 'bold');
  assert.equal(state.doc.toString(), 'hello *world*');
  assert.equal(state.selection.main.from, 7);
  assert.equal(state.selection.main.to, 12);

  // Removing italic unwraps *world*
  state = runFormat(state, 'italic');
  assert.equal(state.doc.toString(), 'hello world');
  assert.equal(state.selection.main.from, 6);
  assert.equal(state.selection.main.to, 11);

  // Selection containing markers itself unwraps
  let selfWrapped = createState('~~done~~', 0, 8);
  selfWrapped = runFormat(selfWrapped, 'strike');
  assert.equal(selfWrapped.doc.toString(), 'done');
  assert.equal(selfWrapped.selection.main.from, 0);
  assert.equal(selfWrapped.selection.main.to, 4);

  // Highlight wrap & unwrap
  let hl = createState('重点', 0, 2);
  hl = runFormat(hl, 'highlight');
  assert.equal(hl.doc.toString(), '==重点==');
  hl = runFormat(hl, 'highlight');
  assert.equal(hl.doc.toString(), '重点');

  // Empty caret inserts pair and second call removes empty pair
  let caret = createState('hi ', 3);
  caret = runFormat(caret, 'code');
  assert.equal(caret.doc.toString(), 'hi ``');
  assert.equal(caret.selection.main.head, 4);
  caret = runFormat(caret, 'code');
  assert.equal(caret.doc.toString(), 'hi ');
  assert.equal(caret.selection.main.head, 3);
});

test('computeFormatCommand handles links for plain text, URL selection, and empty caret', () => {
  const plain = runFormat(createState('看 文档', 2, 4), 'link');
  assert.equal(plain.doc.toString(), '看 [文档]()');
  assert.equal(plain.selection.main.head, 7);

  const url = runFormat(createState('https://example.com', 0, 19), 'link');
  assert.equal(url.doc.toString(), '[](https://example.com)');
  assert.equal(url.selection.main.head, 1);

  const empty = runFormat(createState('', 0), 'link');
  assert.equal(empty.doc.toString(), '[]()');
  assert.equal(empty.selection.main.head, 1);
});

test('computeFormatCommand skips multi-line selections and fenced code blocks', () => {
  const multi = createState('a\nb', 0, 3);
  assert.equal(computeFormatCommand(multi, 'bold'), null);

  const fenced = createState('```js\nconst a = 1;\n```', 6, 11);
  assert.equal(computeFormatCommand(fenced, 'bold'), null);
  assert.equal(computeFormatCommand(fenced, 'link'), null);
});

test('markdownEditing auto-wraps single-line selections on typing pair chars and skips paste/IME/multiline/fenced', () => {
  let state = createState('重点词', 0, 3);
  state = state.update({
    changes: { from: 0, to: 3, insert: '*' },
    userEvent: 'input.type',
  }).state;
  assert.equal(state.doc.toString(), '*重点词*');
  assert.equal(state.selection.main.from, 1);
  assert.equal(state.selection.main.to, 4);

  // Typing * a second time produces **...**
  state = state.update({
    changes: { from: 1, to: 4, insert: '*' },
    userEvent: 'input.type',
  }).state;
  assert.equal(state.doc.toString(), '**重点词**');
  assert.equal(state.selection.main.from, 2);
  assert.equal(state.selection.main.to, 5);

  for (const ch of ['_', '~', '=', '`']) {
    let s = createState('text', 0, 4);
    s = s.update({
      changes: { from: 0, to: 4, insert: ch },
      userEvent: 'input.type',
    }).state;
    assert.equal(s.doc.toString(), `${ch}text${ch}`);
    assert.equal(s.selection.main.from, 1);
    assert.equal(s.selection.main.to, 5);
  }

  // Paste replaces instead of wrapping
  const pasted = createState('text', 0, 4).update({
    changes: { from: 0, to: 4, insert: '*' },
    userEvent: 'input.paste',
  }).state;
  assert.equal(pasted.doc.toString(), '*');

  // IME composition replaces instead of wrapping
  const ime = createState('text', 0, 4).update({
    changes: { from: 0, to: 4, insert: '*' },
    userEvent: 'input.type.compose',
  }).state;
  assert.equal(ime.doc.toString(), '*');

  // Multi-line selection replaces instead of wrapping
  const multi = createState('a\nb', 0, 3).update({
    changes: { from: 0, to: 3, insert: '*' },
    userEvent: 'input.type',
  }).state;
  assert.equal(multi.doc.toString(), '*');

  // Fenced code replaces instead of wrapping
  const fenced = createState('```js\nabc\n```', 6, 9).update({
    changes: { from: 6, to: 9, insert: '`' },
    userEvent: 'input.type',
  }).state;
  assert.equal(fenced.doc.toString(), '```js\n`\n```');
});
