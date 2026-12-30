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

const {
  findFencedCodeBlocks,
  focusChangeEffect,
  isPosInFencedCode,
  markdownLivePreview,
  markdownLivePreviewField,
  parseInlineMarkdownInLine,
} = loadModule('src/markdown-live-preview.ts');
const { markdownLists } = loadModule('src/markdown-lists.ts');
const { noteReferencePills } = loadModule('src/note-reference-pills.ts');
const { tagPills } = loadModule('src/tag-pills.ts');

function createState(doc, anchor = doc.length, withOthers = false) {
  const extensions = withOthers
    ? [
      noteReferencePills(),
      tagPills(),
      markdownLists({ handleRawNewlineFallback: true }),
      markdownLivePreview({ handleRawNewlineFallback: true }),
    ]
    : [markdownLivePreview({ handleRawNewlineFallback: true })];
  return EditorState.create({
    doc,
    selection: { anchor },
    extensions,
  });
}

function collectDecorations(state) {
  const items = [];
  const field = state.field(markdownLivePreviewField);
  field.decorations.between(0, state.doc.length, (from, to, value) => {
    items.push({ from, to, spec: value.spec });
  });
  return items;
}

function getLineClasses(state, lineNo) {
  const line = state.doc.line(lineNo);
  const classes = [];
  const field = state.field(markdownLivePreviewField);
  field.decorations.between(line.from, line.from, (from, _to, value) => {
    if (from === line.from && value.spec?.attributes?.class && value.spec.inclusive === undefined) {
      classes.push(value.spec.attributes.class);
    }
  });
  return classes;
}

function hasReplace(items, from, to) {
  return items.some(item => item.from === from && item.to === to && item.spec?.widget !== undefined || (item.from === from && item.to === to && item.spec?.replace === true) || (item.from === from && item.to === to && !item.spec?.class && !item.spec?.attributes));
}

function hasMark(items, from, to, className) {
  return items.some(item => item.from === from && item.to === to && item.spec?.class === className);
}

test('headings H1-H6 hide prefix when inactive and reveal syntax mark when active', () => {
  const doc = '# Title\n## Sub\nplain';
  let state = createState(doc, doc.length); // caret on "plain"
  let items = collectDecorations(state);
  assert.ok(getLineClasses(state, 1).some(cls => cls.includes('jp-md-heading jp-md-h1')));
  assert.ok(getLineClasses(state, 2).some(cls => cls.includes('jp-md-heading jp-md-h2')));
  assert.ok(hasReplace(items, 0, 2)); // "# "
  assert.ok(hasReplace(items, 8, 11)); // "## "

  state = state.update({ selection: { anchor: 3 } }).state;
  items = collectDecorations(state);
  assert.ok(hasMark(items, 0, 2, 'jp-md-syntax-mark'));
  assert.ok(hasReplace(items, 8, 11));

  state = state.update({ effects: focusChangeEffect.of(false) }).state;
  items = collectDecorations(state);
  assert.ok(hasReplace(items, 0, 2));
});

test('blockquotes style consecutive lines, reveal prefix on cursor, and continue/exit on newline', () => {
  const doc = '> first\n> second\nplain';
  let state = createState(doc, doc.length);
  let items = collectDecorations(state);
  assert.ok(getLineClasses(state, 1).some(cls => cls.includes('jp-md-quote-line jp-md-quote-first') && !cls.includes('jp-md-quote-last')));
  assert.ok(getLineClasses(state, 2).some(cls => cls.includes('jp-md-quote-line jp-md-quote-last') && !cls.includes('jp-md-quote-first')));
  assert.ok(hasReplace(items, 0, 2));
  assert.ok(hasReplace(items, 8, 10));

  state = state.update({ selection: { anchor: 4 } }).state;
  items = collectDecorations(state);
  assert.ok(hasMark(items, 0, 2, 'jp-md-syntax-mark'));

  let editState = createState('>> nested');
  editState = editState.update({
    changes: { from: editState.doc.length, to: editState.doc.length, insert: '\n' },
    userEvent: 'input.type',
  }).state;
  assert.equal(editState.doc.toString(), '>> nested\n>> ');

  editState = editState.update({
    changes: { from: editState.doc.length, to: editState.doc.length, insert: '\n' },
    userEvent: 'input.type',
  }).state;
  assert.equal(editState.doc.toString(), '>> nested\n');
});

test('fenced code blocks detect open/closed/unclosed fences, skip inner decorations, and expose isPosInFencedCode', () => {
  const doc = '```ts\n# not heading\n**not bold**\n```\nplain\n~~~md\n- unclosed';
  const state = createState(doc, doc.length);
  const blocks = findFencedCodeBlocks(state.doc);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].language, 'ts');
  assert.equal(blocks[0].closed, true);
  assert.equal(blocks[0].startLine, 1);
  assert.equal(blocks[0].endLine, 4);
  assert.equal(blocks[1].language, 'md');
  assert.equal(blocks[1].closed, false);

  assert.equal(isPosInFencedCode(doc, 2), true);
  assert.equal(isPosInFencedCode(doc, 10), true);
  assert.equal(isPosInFencedCode(doc, doc.indexOf('plain') + 1), false);
  assert.equal(isPosInFencedCode(doc, doc.length), true);

  assert.ok(getLineClasses(state, 1).some(cls => cls.includes('jp-md-codeblock-open')));
  assert.ok(getLineClasses(state, 2).some(cls => cls.includes('jp-md-codeblock-body')));
  assert.ok(getLineClasses(state, 4).some(cls => cls.includes('jp-md-codeblock-close')));
  const items = collectDecorations(state);
  assert.equal(items.some(item => item.spec?.class === 'jp-md-strong'), false);
});

test('horizontal rules avoid setext heading ambiguity and reveal source when active', () => {
  const doc = '---\n\nparagraph\n---\n\n***\n___';
  let state = createState(doc, 9); // on "paragraph"
  assert.ok(getLineClasses(state, 1).some(cls => cls.includes('jp-md-hr-line')));
  assert.equal(getLineClasses(state, 4).some(cls => cls.includes('jp-md-hr-line')), false);
  assert.ok(getLineClasses(state, 6).some(cls => cls.includes('jp-md-hr-line')));
  assert.ok(getLineClasses(state, 7).some(cls => cls.includes('jp-md-hr-line')));

  state = state.update({ selection: { anchor: 1 } }).state;
  const items = collectDecorations(state);
  assert.ok(hasMark(items, 0, 3, 'jp-md-syntax-mark'));
});

test('inline parser supports nested formatting, links, code spans, escapes, and avoids snake_case', () => {
  const nested = parseInlineMarkdownInLine('**粗体含 *斜体* 文本** 与 ==#工作== 与 `a*b*c`');
  assert.ok(nested.some(t => t.kind === 'bold' && t.from === 0 && t.to === 15));
  assert.ok(nested.some(t => t.kind === 'italic' && t.from === 6 && t.to === 10));
  assert.ok(nested.some(t => t.kind === 'highlight'));
  assert.ok(nested.some(t => t.kind === 'code'));

  const multiTick = parseInlineMarkdownInLine('``use `code` here``');
  assert.equal(multiTick.length, 1);
  assert.equal(multiTick[0].kind, 'code');
  assert.equal(multiTick[0].openLen, 2);
  assert.equal(multiTick[0].closeLen, 2);

  const link = parseInlineMarkdownInLine('看 [文档](https://example.com/a_b) 和 ![图](a.png) 和 [家](geo:1,2)');
  assert.equal(link.filter(t => t.kind === 'link').length, 1);
  assert.equal(link.some(t => t.kind === 'italic'), false);

  const snake = parseInlineMarkdownInLine('foo_bar_baz \\*not italic\\* ~~del~~ ***bi***');
  assert.equal(snake.some(t => t.kind === 'italic'), false);
  assert.ok(snake.some(t => t.kind === 'strike'));
  assert.ok(snake.some(t => t.kind === 'bold-italic'));

  const wrappedWiki = parseInlineMarkdownInLine('**[[my_note_v1]]**');
  assert.equal(wrappedWiki.filter(t => t.kind === 'italic').length, 0);
  assert.equal(wrappedWiki.filter(t => t.kind === 'bold').length, 1);
});

test('live preview coexists cleanly with noteReferencePills, tagPills, and markdownLists without overlapping replaces', () => {
  const doc = '- [ ] **[[my_note_v1]]** 与 ==#工作== 与 [链接](https://example.com/a_b)\n普通行';
  const state = createState(doc, doc.length, true);
  const items = collectDecorations(state);
  assert.ok(items.some(item => item.spec?.class === 'jp-md-strong'));
  assert.ok(items.some(item => item.spec?.class === 'jp-md-highlight'));
  assert.ok(items.some(item => item.spec?.class === 'jp-md-link'));
});
