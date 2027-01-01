const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('esbuild');
const { EditorState, Text } = require('@codemirror/state');

const iconCalls = [];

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
        setIcon(el, name) {
          iconCalls.push(name);
          el.setAttribute('data-icon', name);
        },
      };
    }
    return original(id);
  };
  loaded._compile(code, filename);
  return loaded.exports;
}

const {
  NOTE_REF_PILL_ICON,
  extractReferenceExtension,
  isMentionableVaultFile,
  pickReferencePillIcon,
  getMentionFileBadge,
  formatWikilinkLabel,
  findNoteReferencesInLine,
  findNoteReferences,
  noteReferenceField,
  computeNoteReferenceDeleteEdit,
  clampSelectionOutsideNoteReferences,
  noteReferencePills,
  enhanceNoteReferencePills,
} = loadModule('src/note-reference-pills.ts');
const { markdownLists } = loadModule('src/markdown-lists.ts');

function createEditorState(doc, selection, extraExtensions = []) {
  return EditorState.create({
    doc,
    selection,
    extensions: [noteReferencePills(), ...extraExtensions],
  });
}

function getDecoratedRanges(state) {
  const ranges = [];
  state.field(noteReferenceField).between(0, state.doc.length, (from, to, value) => {
    ranges.push({
      from,
      to,
      label: value.spec.widget.label,
      ariaLabel: value.spec.widget.ariaLabel,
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
      this.childNodes = value ? [new FakeText(String(value))] : [];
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
    append(...nodes) {
      for (const node of nodes) this.appendChild(node);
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
        if (part === 'a.internal-link') {
          return this.tagName === 'A' && this.classList.contains('internal-link');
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
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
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
  return { doc, FakeElement, FakeText };
}

test('formatWikilinkLabel handles plain, nested, extension, alias, and heading targets', () => {
  assert.equal(formatWikilinkLabel('周报'), '周报');
  assert.equal(formatWikilinkLabel('Projects/2026/周报.md'), '周报');
  assert.equal(formatWikilinkLabel('Projects/周报|本周总结'), '本周总结');
  assert.equal(formatWikilinkLabel('Projects/周报.md|'), '周报');
  assert.equal(formatWikilinkLabel('Projects/方案#背景#目标'), '方案 > 背景 > 目标');
  assert.equal(formatWikilinkLabel('#第一部分'), '第一部分');
});

test('findNoteReferences parses valid wikilinks and skips embeds, escapes, blanks, and code', () => {
  const line = '看 [[Projects/计划.md]] 和 [[[2026] Plan]]，忽略 ![[a.png]] \\[[转义]] `[[]]` `[[代码内]]` ``[[双反引号]]`` [[]] [[ ]] [[未闭合';
  const matches = findNoteReferencesInLine(line);
  assert.deepEqual(
    matches.map(m => ({ raw: m.raw, label: m.label })),
    [
      { raw: '[[Projects/计划.md]]', label: '计划' },
      { raw: '[[[2026] Plan]]', label: '[2026] Plan' },
    ],
  );

  const doc = Text.of([
    '第一行 [[笔记A]]',
    '```md',
    '[[围栏内]]',
    '```',
    '最后 [[笔记B|B]]',
  ]);
  assert.deepEqual(
    findNoteReferences(doc).map(m => ({ raw: m.raw, label: m.label })),
    [
      { raw: '[[笔记A]]', label: '笔记A' },
      { raw: '[[笔记B|B]]', label: 'B' },
    ],
  );
});

test('noteReferenceField and atomic deletion handle trailing space, forward delete, selection, and markdown lists', () => {
  const doc = '看 [[周报]] 继续';
  const state = createEditorState(doc, { anchor: 8 }); // right after `]]`
  assert.deepEqual(getDecoratedRanges(state), [
    { from: 2, to: 8, label: '周报', ariaLabel: '周报', selected: false },
  ]);

  // Directly after pill: backspace deletes the entire pill.
  let edit = computeNoteReferenceDeleteEdit(state, true);
  assert.deepEqual(edit.changes, { from: 2, to: 8 });
  assert.equal(edit.userEvent, 'delete.backward');

  // After a single trailing space: backspace deletes pill + trailing space.
  const afterSingleSpace = createEditorState(doc, { anchor: 9 });
  edit = computeNoteReferenceDeleteEdit(afterSingleSpace, true);
  assert.deepEqual(edit.changes, { from: 2, to: 9 });

  // After double space: backspace does NOT touch the pill.
  const afterDoubleSpace = createEditorState('看 [[周报]]  继续', { anchor: 10 });
  assert.equal(computeNoteReferenceDeleteEdit(afterDoubleSpace, true), null);

  // Before pill: Delete removes the entire pill.
  const beforePill = createEditorState(doc, { anchor: 2 });
  edit = computeNoteReferenceDeleteEdit(beforePill, false);
  assert.deepEqual(edit.changes, { from: 2, to: 8 });
  assert.equal(edit.userEvent, 'delete.forward');

  // Selection intersecting the pill marks it selected and expands deletion to full token.
  const partialSel = createEditorState(doc, { anchor: 4, head: 10 });
  assert.equal(getDecoratedRanges(partialSel)[0].selected, true);
  edit = computeNoteReferenceDeleteEdit(partialSel, true);
  assert.deepEqual(edit.changes, { from: 2, to: 10 });

  // Clamping moves caret/selection out of capsule interior.
  assert.deepEqual(clampSelectionOutsideNoteReferences(state, 4, 4), { from: 8, to: 8 });
  assert.deepEqual(clampSelectionOutsideNoteReferences(state, 4, 10), { from: 2, to: 10 });

  // Coexistence with markdownLists: `- [[周报]] ` deletes pill + space first, leaving `- `.
  const listState = createEditorState('- [[周报]] ', { anchor: 9 }, [markdownLists()]);
  const listEdit = computeNoteReferenceDeleteEdit(listState, true);
  assert.deepEqual(listEdit.changes, { from: 2, to: 9 });
  const nextListState = listState.update({ changes: listEdit.changes, selection: listEdit.selection }).state;
  assert.equal(nextListState.doc.toString(), '- ');
  assert.equal(nextListState.selection.main.head, 2);
});

test('enhanceNoteReferencePills wraps internal links, compacts paths, keeps aliases, skips code, and is idempotent', () => {
  iconCalls.length = 0;
  const { doc } = createFakeDOM();
  const root = doc.createElement('div');

  const plainLink = doc.createElement('a');
  plainLink.className = 'internal-link';
  plainLink.setAttribute('data-href', 'Projects/Plan.md');
  plainLink.textContent = 'Projects/Plan.md';
  root.appendChild(plainLink);

  const aliasLink = doc.createElement('a');
  aliasLink.className = 'internal-link';
  aliasLink.setAttribute('data-href', 'Projects/Plan.md');
  const em = doc.createElement('em');
  em.textContent = '计划别名';
  aliasLink.appendChild(em);
  root.appendChild(aliasLink);

  const pre = doc.createElement('pre');
  const code = doc.createElement('code');
  const codeLink = doc.createElement('a');
  codeLink.className = 'internal-link';
  codeLink.setAttribute('data-href', 'InsideCode');
  codeLink.textContent = 'InsideCode';
  code.appendChild(codeLink);
  pre.appendChild(code);
  root.appendChild(pre);

  const previousCreateSpan = global.createSpan;
  global.createSpan = () => doc.createElement('span');
  try {
    enhanceNoteReferencePills(root);
    enhanceNoteReferencePills(root);
  } finally {
    global.createSpan = previousCreateSpan;
  }

  assert.equal(plainLink.classList.contains('jp-note-ref-pill'), true);
  assert.equal(plainLink.classList.contains('jp-note-ref-pill--card'), true);
  assert.equal(plainLink.childElementCount, 2);
  assert.equal(plainLink.querySelector('span').getAttribute('data-icon'), NOTE_REF_PILL_ICON);
  assert.equal(plainLink.querySelectorAll('span')[1].textContent, 'Plan');
  assert.equal(plainLink.getAttribute('aria-label'), 'Projects/Plan.md');
  assert.equal(plainLink.hasAttribute('title'), false);

  assert.equal(aliasLink.classList.contains('jp-note-ref-pill'), true);
  assert.equal(aliasLink.childElementCount, 2);
  assert.equal(aliasLink.querySelectorAll('span')[1].childNodes[0], em);
  assert.equal(aliasLink.textContent, '计划别名');
  assert.equal(aliasLink.hasAttribute('title'), false);

  assert.equal(codeLink.classList.contains('jp-note-ref-pill'), false);
  assert.equal(iconCalls.length, 2);
});

test('mention type helpers and capsules support .md, .canvas, .base, and gated .remix', () => {
  assert.equal(extractReferenceExtension('2-Areas/原型页.remix#首页|二期'), 'remix');
  assert.equal(isMentionableVaultFile({ path: 'a.md', extension: 'md' }), true);
  assert.equal(isMentionableVaultFile('Maps/梳理.canvas'), true);
  assert.equal(isMentionableVaultFile('Tables/清单.base'), true);
  assert.equal(isMentionableVaultFile('2-Areas/原型页.remix'), false);
  assert.equal(isMentionableVaultFile('2-Areas/原型页.remix', { includeRemix: true }), true);
  assert.equal(isMentionableVaultFile('docs/spec.pdf', { includeRemix: true }), false);
  assert.equal(isMentionableVaultFile('assets/shot.webp', { includeRemix: true }), false);
  assert.equal(isMentionableVaultFile('data.json', { includeRemix: true }), false);

  assert.equal(formatWikilinkLabel('Maps/梳理.canvas'), '梳理');
  assert.equal(formatWikilinkLabel('Tables/清单.base'), '清单');
  assert.equal(formatWikilinkLabel('2-Areas/原型页.remix'), '原型页');
  assert.equal(formatWikilinkLabel('2-Areas/原型页.remix#首页'), '原型页 > 首页');
  assert.equal(formatWikilinkLabel('2-Areas/原型页.remix|首页改版'), '首页改版');

  assert.equal(pickReferencePillIcon('note.md'), 'file-text');
  assert.equal(pickReferencePillIcon('Maps/梳理.canvas'), 'layout-dashboard');
  assert.equal(pickReferencePillIcon('Tables/清单.base'), 'table');
  assert.equal(pickReferencePillIcon('2-Areas/原型页.remix'), 'layout-template');
  assert.equal(getMentionFileBadge('note.md'), '');
  assert.equal(getMentionFileBadge('Maps/梳理.canvas'), 'Canvas');
  assert.equal(getMentionFileBadge('Tables/清单.base'), 'Base');
  assert.equal(getMentionFileBadge('2-Areas/原型页.remix'), 'Remix');

  iconCalls.length = 0;
  const { doc } = createFakeDOM();
  const root = doc.createElement('div');
  for (const [href, text] of [
    ['Maps/梳理.canvas', '梳理.canvas'],
    ['Tables/清单.base', 'Tables/清单.base'],
    ['2-Areas/原型页.remix', '2-Areas/原型页.remix'],
  ]) {
    const a = doc.createElement('a');
    a.className = 'internal-link';
    a.setAttribute('data-href', href);
    a.textContent = text;
    root.appendChild(a);
  }
  const previousCreateSpan = global.createSpan;
  global.createSpan = () => doc.createElement('span');
  try {
    enhanceNoteReferencePills(root);
  } finally {
    global.createSpan = previousCreateSpan;
  }
  const pills = root.querySelectorAll('a.internal-link');
  assert.deepEqual(
    pills.map(p => [p.querySelector('span').getAttribute('data-icon'), p.querySelectorAll('span')[1].textContent]),
    [
      ['layout-dashboard', '梳理'],
      ['table', '清单'],
      ['layout-template', '原型页'],
    ],
  );
});
