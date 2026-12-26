const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');
const { EditorState, Text, Transaction } = require('@codemirror/state');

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
  loaded.require = id => {
    if (id === 'obsidian') {
      return {
        setIcon() {},
      };
    }
    return original(id);
  };
  loaded._compile(code, filename);
  return loaded.exports;
}

const {
  commitActiveTagEffect,
  findTagsInLine,
  findTags,
  tagPillField,
  computeTagPillDeleteEdit,
  clampSelectionOutsideTagPills,
  isPosTouchingLockedTagPill,
  tagPills,
  enhanceTagPills,
} = loadModule('src/tag-pills.ts');
const {
  computeNoteReferenceDeleteEdit,
  noteReferencePills,
} = loadModule('src/note-reference-pills.ts');
const { markdownLists } = loadModule('src/markdown-lists.ts');

function createEditorState(doc, selection, extraExtensions = []) {
  return EditorState.create({
    doc,
    selection,
    extensions: [noteReferencePills(), tagPills(), ...extraExtensions],
  });
}

function getTagPillRanges(state) {
  const ranges = [];
  state.field(tagPillField).decorations.between(0, state.doc.length, (from, to, value) => {
    ranges.push({
      from,
      to,
      raw: value.spec.widget.raw,
      selected: value.spec.widget.selected,
    });
  });
  return ranges;
}

function createFakeDOM() {
  class FakeClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    syncFromString(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    syncToEl() {
      this.el._className = [...this.set].join(' ');
    }
    add(...names) {
      for (const name of names) {
        if (name) this.set.add(name);
      }
      this.syncToEl();
    }
    contains(name) {
      return this.set.has(name);
    }
  }

  class FakeNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentNode = null;
    }
  }

  class FakeText extends FakeNode {
    constructor(text) {
      super(3);
      this.data = text;
    }
    get textContent() {
      return this.data;
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName, ownerDocument) {
      super(1);
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this.attrs = new Map();
      this.childNodes = [];
      this._className = '';
      this.classList = new FakeClassList(this);
    }
    get className() {
      return this._className;
    }
    set className(value) {
      this._className = String(value || '');
      this.classList.syncFromString(this._className);
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get childElementCount() {
      return this.childNodes.filter(child => child.nodeType === 1).length;
    }
    get textContent() {
      return this.childNodes.map(child => child.textContent).join('');
    }
    set textContent(value) {
      if (value) {
        const text = new FakeText(String(value));
        text.parentNode = this;
        this.childNodes = [text];
      } else {
        this.childNodes = [];
      }
    }
    setAttribute(name, value) {
      const str = String(value);
      this.attrs.set(name, str);
      if (name === 'class') this.className = str;
    }
    getAttribute(name) {
      if (name === 'class') return this._className || null;
      return this.attrs.has(name) ? this.attrs.get(name) : null;
    }
    hasAttribute(name) {
      return this.attrs.has(name);
    }
    appendChild(child) {
      if (child.parentNode) {
        const idx = child.parentNode.childNodes.indexOf(child);
        if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
      }
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    matches(selector) {
      const parts = selector.split(',').map(s => s.trim());
      return parts.some(part => {
        if (part === 'a.tag') {
          return this.tagName === 'A' && this.classList.contains('tag');
        }
        return this.tagName === part.toUpperCase();
      });
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.childNodes || []) {
          if (child.nodeType === 1) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }
  }

  const doc = {
    createElement(tagName) {
      return new FakeElement(tagName, doc);
    },
    createTextNode(text) {
      return new FakeText(text);
    },
  };
  return { doc };
}

test('findTagsInLine and findTags parse valid tags and skip headings, numbers, code, links, wikilinks, and embeds', () => {
  const line = '- #标签 #工作/周报 #2026年 #商汤小浣熊。 跳过 #2026 \\#转义 abc#word `#code` [[笔记 #标题]] ![[图片 #1.png]] [#链接](https://a.com/x#y) ![#图](a.png)';
  assert.deepEqual(
    findTagsInLine(line).map(m => m.raw),
    ['#标签', '#工作/周报', '#2026年', '#商汤小浣熊'],
  );

  assert.deepEqual(findTagsInLine('# 标题'), []);
  assert.deepEqual(findTagsInLine('## 二级标题'), []);

  const doc = Text.of([
    '#开头标签',
    '```md',
    '#围栏内',
    '```',
    '结束 #tail_tag',
  ]);
  assert.deepEqual(
    findTags(doc).map(m => ({ from: m.from, to: m.to, raw: m.raw })),
    [
      { from: 0, to: 5, raw: '#开头标签' },
      { from: 24, to: 33, raw: '#tail_tag' },
    ],
  );
});

test('tagPillField locks initial/programmatic tags immediately and keeps actively typed tags editable until committed', () => {
  // Initial doc (e.g. startEdit loading an old memo with trailing tag and no space) locks immediately.
  const initial = createEditorState('记一条 #商汤小浣熊', { anchor: 10 });
  assert.deepEqual(getTagPillRanges(initial), [
    { from: 4, to: 10, raw: '#商汤小浣熊', selected: false },
  ]);
  assert.equal(isPosTouchingLockedTagPill(initial, 10), true);

  // Moving selection does not unlock an already-locked pill.
  const moved = initial.update({ selection: { anchor: 10 } }).state;
  assert.equal(getTagPillRanges(moved).length, 1);
  assert.equal(moved.field(tagPillField).activeTypingRange, null);

  // Typing `#` then characters keeps the tag editable while typing.
  let state = createEditorState('', { anchor: 0 });
  state = state.update({
    changes: { from: 0, to: 0, insert: '#' },
    selection: { anchor: 1 },
    userEvent: 'input.type',
  }).state;
  assert.deepEqual(getTagPillRanges(state), []);

  state = state.update({
    changes: { from: 1, to: 1, insert: '工' },
    selection: { anchor: 2 },
    userEvent: 'input.type.compose',
  }).state;
  assert.deepEqual(getTagPillRanges(state), []);
  assert.deepEqual(state.field(tagPillField).activeTypingRange, { from: 0, to: 2 });
  assert.equal(isPosTouchingLockedTagPill(state, 2), false);

  state = state.update({
    changes: { from: 2, to: 2, insert: '作' },
    selection: { anchor: 3 },
    userEvent: 'input.type.compose',
  }).state;
  assert.deepEqual(getTagPillRanges(state), []);
  assert.deepEqual(state.field(tagPillField).activeTypingRange, { from: 0, to: 3 });

  // Backspace while actively typing shrinks without locking.
  state = state.update({
    changes: { from: 2, to: 3 },
    selection: { anchor: 2 },
    userEvent: 'delete.backward',
  }).state;
  assert.deepEqual(getTagPillRanges(state), []);
  assert.deepEqual(state.field(tagPillField).activeTypingRange, { from: 0, to: 2 });

  // Typing a trailing space locks the tag immediately.
  const afterSpace = state.update({
    changes: { from: 2, to: 2, insert: ' ' },
    selection: { anchor: 3 },
    userEvent: 'input.type',
  }).state;
  assert.deepEqual(getTagPillRanges(afterSpace), [
    { from: 0, to: 2, raw: '#工', selected: false },
  ]);
  assert.equal(isPosTouchingLockedTagPill(afterSpace, 3), false);

  // Typing punctuation locks the tag immediately.
  const afterPunct = state.update({
    changes: { from: 2, to: 2, insert: '。' },
    selection: { anchor: 3 },
    userEvent: 'input.type',
  }).state;
  assert.deepEqual(getTagPillRanges(afterPunct), [
    { from: 0, to: 2, raw: '#工', selected: false },
  ]);

  // Moving cursor outside locks the active tag.
  const afterMoveOut = state.update({ selection: { anchor: 0 } }).state;
  assert.equal(getTagPillRanges(afterMoveOut).length, 1);

  // Blur effect locks the active tag.
  const afterBlur = state.update({ effects: commitActiveTagEffect.of(null) }).state;
  assert.equal(getTagPillRanges(afterBlur).length, 1);

  // Paste and programmatic insertion (e.g. choosing from # suggest) lock immediately.
  const pasted = createEditorState('', { anchor: 0 }).update({
    changes: { from: 0, to: 0, insert: '#粘贴标签' },
    selection: { anchor: 5 },
    userEvent: 'input.paste',
  }).state;
  assert.equal(getTagPillRanges(pasted).length, 1);

  const insertedBySuggest = createEditorState('', { anchor: 0 }).update({
    changes: { from: 0, to: 0, insert: '#候选标签' },
    selection: { anchor: 5 },
    annotations: Transaction.addToHistory.of(false),
  }).state;
  assert.equal(getTagPillRanges(insertedBySuggest).length, 1);
});

test('tagPill atomic deletion, selection clamping, and coexistence with noteReferencePills and markdownLists', () => {
  const doc = '看 #标签 继续';
  const state = createEditorState(doc, { anchor: 5 });
  assert.deepEqual(getTagPillRanges(state), [
    { from: 2, to: 5, raw: '#标签', selected: false },
  ]);

  // Backspace right after pill removes the whole pill.
  let edit = computeTagPillDeleteEdit(state, true);
  assert.deepEqual(edit.changes, { from: 2, to: 5 });
  assert.equal(edit.userEvent, 'delete.backward');

  // Backspace after a single trailing space removes pill + trailing space.
  const afterSingleSpace = createEditorState(doc, { anchor: 6 });
  edit = computeTagPillDeleteEdit(afterSingleSpace, true);
  assert.deepEqual(edit.changes, { from: 2, to: 6 });

  // Double space does not delete the pill.
  const afterDoubleSpace = createEditorState('看 #标签  继续', { anchor: 7 });
  assert.equal(computeTagPillDeleteEdit(afterDoubleSpace, true), null);

  // Delete from pill start removes the whole pill.
  const beforePill = createEditorState(doc, { anchor: 2 });
  edit = computeTagPillDeleteEdit(beforePill, false);
  assert.deepEqual(edit.changes, { from: 2, to: 5 });
  assert.equal(edit.userEvent, 'delete.forward');

  // Selection intersecting the pill marks it selected and expands deletion to full token.
  const partialSel = createEditorState(doc, { anchor: 3, head: 7 });
  assert.equal(getTagPillRanges(partialSel)[0].selected, true);
  edit = computeTagPillDeleteEdit(partialSel, true);
  assert.deepEqual(edit.changes, { from: 2, to: 7 });

  // Selection clamping pushes caret/selection outside locked pill bounds.
  assert.deepEqual(clampSelectionOutsideTagPills(state, 3, 3), { from: 5, to: 5 });
  assert.deepEqual(clampSelectionOutsideTagPills(state, 3, 7), { from: 2, to: 7 });

  // Coexistence with markdownLists and noteReferencePills: `- [[周报]] #标签 `.
  let combo = createEditorState('- [[周报]] #标签 ', { anchor: 13 }, [markdownLists()]);
  assert.equal(computeNoteReferenceDeleteEdit(combo, true), null);
  const tagDel = computeTagPillDeleteEdit(combo, true);
  assert.deepEqual(tagDel.changes, { from: 9, to: 13 });
  combo = combo.update({ changes: tagDel.changes, selection: tagDel.selection }).state;
  assert.equal(combo.doc.toString(), '- [[周报]] ');
  const refDel = computeNoteReferenceDeleteEdit(combo, true);
  assert.deepEqual(refDel.changes, { from: 2, to: 9 });
  combo = combo.update({ changes: refDel.changes, selection: refDel.selection }).state;
  assert.equal(combo.doc.toString(), '- ');
});

test('enhanceTagPills wraps rendered a.tag anchors, keeps href, avoids title, skips code, and is idempotent', () => {
  const { doc } = createFakeDOM();
  const root = doc.createElement('div');

  const tag = doc.createElement('a');
  tag.className = 'tag';
  tag.setAttribute('href', '#商汤小浣熊');
  tag.textContent = '#商汤小浣熊';
  root.appendChild(tag);

  const pre = doc.createElement('pre');
  const code = doc.createElement('code');
  const codeTag = doc.createElement('a');
  codeTag.className = 'tag';
  codeTag.setAttribute('href', '#代码');
  codeTag.textContent = '#代码';
  code.appendChild(codeTag);
  pre.appendChild(code);
  root.appendChild(pre);

  const previousCreateSpan = global.createSpan;
  global.createSpan = () => doc.createElement('span');
  try {
    enhanceTagPills(root);
    enhanceTagPills(root);
  } finally {
    global.createSpan = previousCreateSpan;
  }

  assert.equal(tag.classList.contains('jp-tag-pill'), true);
  assert.equal(tag.classList.contains('jp-tag-pill--card'), true);
  assert.equal(tag.getAttribute('href'), '#商汤小浣熊');
  assert.equal(tag.hasAttribute('title'), false);
  assert.equal(tag.childElementCount, 1);
  assert.equal(tag.childNodes[0].classList.contains('jp-tag-pill-label'), true);
  assert.equal(tag.childNodes[0].textContent, '#商汤小浣熊');

  assert.equal(codeTag.classList.contains('jp-tag-pill'), false);
});
