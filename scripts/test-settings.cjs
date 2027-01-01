(async () => {
/* Run with node scripts/test-settings.cjs. No browser or extra test dependency. */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const path = require('node:path');
const esbuild = require('esbuild');

// Geometry assertions ignore redundant specificity weights, but retain declarations and states.
function assertionCss(file) {
  let css = require('node:fs').readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(\.jp-[\w-]+)(?:\1)+/g, '$1');
  for (let i = 0; i < 3; i++) css = css.replace(/([^{}]+)\{([^{}]*)\}\s*([^{}]+)\{([^{}]*)\}/g,
    (whole, a, bodyA, b, bodyB) => a.trim() === b.trim() ? `${a}{${bodyA}${bodyB}}` : whole);
  return css;
}

// Small DOM/Obsidian doubles keep these tests independent of a running vault.
// They exercise render structure and callbacks, not layout or visual acceptance.
let focused;
const ownerDocument = { testDocument: true };
class Element {
  constructor(tag = 'div', opts = {}) {
    this.tagName = tag;
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.attrs = { ...opts.attr };
    this.classes = new Set((opts.cls || '').split(' ').filter(Boolean));
    this.listeners = {};
    this.ownText = opts.text || '';
    this.value = opts.value || opts.attr?.value || '';
    this.placeholder = opts.attr?.placeholder || '';
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.offsetTop = 0;
    this.parentElement = null;
    this.classList = { add: (...names) => this.addClass(...names), remove: (...names) => names.forEach(name => this.classes.delete(name)) };
  }
  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.ownText = value; this.children = []; }
  createEl(tag, opts) {
    const child = new Element(tag, typeof opts === 'string' ? { cls: opts } : opts);
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  createDiv(opts) { return this.createEl('div', opts); }
  createSpan(opts) { return this.createEl('span', opts); }
  appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx !== -1) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  addClass(...names) { names.forEach(name => this.classes.add(name)); }
  removeClass(...names) { names.forEach(name => this.classes.delete(name)); }
  hasClass(name) { return this.classes.has(name); }
  toggleClass(name, enabled) { if (enabled) this.classes.add(name); else this.classes.delete(name); }
  setCssStyles(styles) { this.styles = { ...this.styles, ...styles }; }
  setText(value) { this.textContent = value; }
  empty() { this.children = []; this.ownText = ''; }
  hide() { this.hidden = true; }
  show() { this.hidden = false; }
  isShown() { return !this.hidden; }
  setAttribute(key, value) { this.attrs[key] = value; }
  setAttr(key, value) { this.attrs[key] = value; }
  getAttribute(key) { return this.attrs[key]; }
  addEventListener(key, fn) { (this.listeners[key] ??= []).push(fn); }
  dispatchEvent(event) {
    let stopped = false;
    const ev = event && typeof event === 'object' ? event : { type: String(event) };
    if (typeof ev.stopImmediatePropagation !== 'function') {
      ev.stopImmediatePropagation = () => { stopped = true; };
    }
    for (const fn of (this.listeners[ev.type] || [])) {
      fn(ev);
      if (stopped) break;
    }
    return true;
  }
  click() { return Promise.all((this.listeners.click || []).map(fn => fn({ stopPropagation() {}, preventDefault() {} }))); }
  matches(selector) {
    return selector.split(',').some(part => {
      const token = part.trim();
      if (!token) return false;
      const cls = token.match(/^\.([\w-]+)$/)?.[1];
      if (cls) return this.classes.has(cls);
      const attrMatch = token.match(/^\[([\w-]+)="([^"]+)"\]$/);
      if (attrMatch) return this.attrs[attrMatch[1]] === attrMatch[2];
      if (/^[a-zA-Z][\w-]*$/.test(token)) return this.tagName.toLowerCase() === token.toLowerCase();
      return false;
    });
  }
  closest(selector) {
    let curr = this;
    while (curr) {
      if (typeof curr.matches === 'function' && curr.matches(selector)) return curr;
      curr = curr.parentElement;
    }
    return null;
  }
  key(key) {
    const event = { key, prevented: false, preventDefault() { this.prevented = true; } };
    (this.listeners.keydown || []).forEach(fn => fn(event));
    return event;
  }
  contains(element) { return this === element || this.children.some(child => child.contains(element)); }
  focus() { focused = this; this.ownerDocument.activeElement = this; }
  blur() {
    if (focused === this) focused = null;
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  getBoundingClientRect() { return { left: 0, bottom: 30 }; }
  querySelectorAll(selector) {
    const matches = el => {
      if (/^[a-z]+$/.test(selector) && el.tagName !== selector) return false;
      const className = selector.match(/^\.([\w-]+)/)?.[1];
      if (className && !el.classes.has(className)) return false;
      for (const [, key, value] of selector.matchAll(/\[([\w-]+)="([^"]+)"\]/g)) {
        if (el.attrs[key] !== value) return false;
      }
      return true;
    };
    return this.children.flatMap(child => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}
class Control {
  constructor(parent, tag = 'input') { this.el = parent.createEl(tag); this.el.component = this; }
  setValue(value) { this.value = value; return this; }
  setPlaceholder(value) { this.placeholder = value; return this; }
  setLimits(...limits) { this.limits = limits; return this; }
  onChange(fn) { this.change = fn; return this; }
}
class Button {
  constructor(parent) { this.buttonEl = parent.createEl('button'); this.buttonEl.component = this; }
  setButtonText(text) { this.buttonEl.setText(text); return this; }
  setCta() { this.buttonEl.addClass('mod-cta'); return this; }
  setTooltip(text) { this.tooltip = text; return this; }
  onClick(fn) { this.buttonEl.addEventListener('click', fn); return this; }
}
class Setting {
  constructor(parent) {
    this.settingEl = parent.createDiv({ cls: 'setting-item' });
    this.settingEl.setting = this;
    this.nameEl = this.settingEl.createDiv({ cls: 'setting-item-name' });
    this.controlEl = this.settingEl.createDiv({ cls: 'setting-item-control' });
  }
  setName(name) { this.name = name; this.nameEl.setText(name); return this; }
  setDesc(desc) { this.desc = desc; return this; }
  setHeading() { this.heading = true; return this; }
  addText(fn) { fn(new Control(this.controlEl)); return this; }
  addColorPicker(fn) { fn(new Control(this.controlEl)); return this; }
  addToggle(fn) { fn(new Control(this.controlEl)); return this; }
  addSlider(fn) { fn(new Control(this.controlEl)); return this; }
  addButton(fn) { fn(new Button(this.controlEl)); return this; }
}
class Menu {
  static latest;
  constructor() { this.items = []; Menu.latest = this; }
  addItem(fn) {
    const item = {
      setTitle(title) { this.title = title; return this; },
      setIcon(icon) { this.icon = icon; return this; },
      setChecked(checked) { this.checked = checked; return this; },
      setDisabled(disabled) { this.disabled = disabled; return this; },
      onClick(callback) { this.callback = callback; return this; },
    };
    fn(item); this.items.push(item); return this;
  }
  addSeparator() { return this; }
  onHide(fn) { this.hideCallback = fn; }
  showAtPosition(position, doc) { this.position = position; this.document = doc; }
  showAtMouseEvent(evt) { this.mouseEvent = evt; }
  async choose(title) {
    const item = this.items.find(item => item.title === title);
    assert.ok(item, `Missing menu option: ${title}`);
    try { await item.callback(); } finally { this.hideCallback?.(); }
  }
}
class TFolder { constructor(path, children = []) { this.path = path; this.children = children; } }
class TFile { constructor(path) { this.path = path; this.basename = path.split('/').pop().replace(/\.[^.]+$/, ''); } }
class FuzzySuggestModal {
  constructor() { this.modalEl = new Element(); }
  setPlaceholder(value) { this.placeholder = value; }
  open() { FuzzySuggestModal.latest = this; }
}
let hostLanguage = 'zh';
let legacyHost = false;
let momentLanguage = 'zh-cn';
const notices = [];
const registeredIcons = new Map();
class TestModal {
  static latest;
  constructor(app) {
    this.app = app;
    this.modalEl = new Element();
    this.titleEl = this.modalEl.createDiv();
    this.contentEl = this.modalEl.createDiv();
  }
  open() { TestModal.latest = this; this.opened = true; this.onOpen?.(); }
  close() { this.opened = false; this.onClose?.(); }
}
const clipboardWrites = [], openedUrls = [];
let clipboardError = null, emailOpenError = null;
const obsidian = {
  Setting, Menu, TFolder, TFile, FuzzySuggestModal, ButtonComponent: Button, normalizePath: path => path,
  Vault: {
    recurseChildren(folder, cb) {
      cb(folder);
      for (const child of folder.children || []) {
        if (child instanceof TFolder) obsidian.Vault.recurseChildren(child, cb);
        else cb(child);
      }
    },
  },
  Platform: { isMacOS: true, isMobile: false, isIosApp: false },
  Scope: class {
    constructor(parent) { this.parent = parent; this.bindings = []; }
    register(modifiers, key, callback) { this.bindings.push({ modifiers, key, callback }); }
  },
  Plugin: class { constructor(app) { this.app = app; } },
  Component: class { load() {} unload() {} register() {} }, ItemView: class {}, Modal: TestModal, MarkdownView: class {},
  PluginSettingTab: class {
    constructor(app) { this.app = app; this.containerEl = new Element(); }
  },
  getLanguage: () => { if (legacyHost) throw Error('Not available'); return hostLanguage; },
  requireApiVersion: () => false,
  moment: Object.assign(() => ({ year: () => 2026 }), { locale: () => momentLanguage }),
  addIcon: (id, svg) => registeredIcons.set(id, svg),
  setIcon: (el, icon) => { el.icon = icon; },
  Notice: class { constructor(message) { notices.push(typeof message === 'string' ? message : message.textContent); } },
};
const root = path.resolve(__dirname, '..');
const output = (await esbuild.build({
  stdin: {
    contents: `export * from './src/i18n'; export { SparkMemoSettingTab, FolderSuggestModal } from './src/settings-tab'; export { DEFAULT_SETTINGS } from './src/section'; export { default as SparkMemoPlugin } from './src/main'; export { JournalCaptureView, CalendarPickerModal, ImageMetadataConfirmModal, DeleteConfirmModal, TagRenameModal, TagPickerModal, TagDeleteConfirmModal, ImagePreviewModal, ThreadLinkExistingModal } from './src/capture-view'; export { ShareCardModal } from './src/share-card-modal'; export { isMyClaudianAvailable, openMemoInMyClaudian } from './src/myclaudian-bridge';`,
    resolveDir: root,
  },
  bundle: true, write: false, platform: 'node', format: 'cjs',
  external: ['obsidian', '@codemirror/*'],
  plugins: [{ name: 'test-calendar-export', setup(build) {
    build.onLoad({ filter: /capture-view\.ts$/ }, ({ path: file }) => ({
      contents: require('node:fs').readFileSync(file, 'utf8') + '\nexport { CalendarPickerModal, ImageMetadataConfirmModal, DeleteConfirmModal, TagRenameModal, TagPickerModal, TagDeleteConfirmModal, ImagePreviewModal, ThreadLinkExistingModal };', loader: 'ts',
    }));
    build.onLoad({ filter: /settings-tab\.ts$/ }, ({ path: file }) => ({
      contents: require('node:fs').readFileSync(file, 'utf8') + '\nexport { FolderSuggestModal };', loader: 'ts',
    }));
  } }],
  loader: { '.wasm': 'binary' },
  define: { __PLUGIN_VERSION__: JSON.stringify('0.2.6'), __BUILD_NUMBER__: JSON.stringify('test-build') },
})).outputFiles[0].text;
const loaded = { exports: {} };
const runtimeMath = Object.create(Math);
let previewDecodeFails = false;
let previewCanvas = null;
class TestImage {
  constructor() { this.naturalWidth = 2; this.naturalHeight = 2; }
  set src(value) { if (previewDecodeFails) this.onerror?.(); else this.onload?.(); }
}

const runtimeWindow = {
  app: { internalPlugins: { plugins: { 'daily-notes': { enabled: true } } }, plugins: { getPlugin: () => null } },
  setTimeout: () => 0, clearTimeout() {},
  setInterval: () => 0, clearInterval() {},
  MutationObserver: class { observe() {} disconnect() {} },
  open(url, target) { if (emailOpenError) throw emailOpenError; openedUrls.push({ url, target }); },
};
const runtimeNavigator = {
  mediaDevices: { getUserMedia: async () => { throw Error('No test microphone'); } },
  clipboard: { async writeText(text) { if (clipboardError) throw clipboardError; clipboardWrites.push(text); } },
};
class TestMediaRecorder {
  static latest;
  static isTypeSupported() { return false; }
  constructor(stream) {
    if (TestMediaRecorder.constructorError) throw TestMediaRecorder.constructorError;
    this.stream = stream; this.state = 'inactive'; TestMediaRecorder.latest = this;
  }
  start() { this.state = 'recording'; }
  stop() {
    assert.notEqual(this.state, 'inactive');
    this.state = 'inactive';
    // Match the browser: the final data and stop event arrive after stop() returns.
    this.stopping = Promise.resolve().then(async () => {
      this.ondataavailable?.({ data: new Blob(['recorded audio'], { type: 'audio/webm' }) });
      await this.onstop?.();
    });
  }
}

const runtimePerformance = { now: () => performance.now() };
const sandboxContext = {
  module: loaded, exports: loaded.exports,
  require: name => name === 'obsidian' ? obsidian : require(name),
  Buffer, URL, Blob, Event, Math: runtimeMath, Image: TestImage, document: ownerDocument, window: runtimeWindow, navigator: runtimeNavigator, MediaRecorder: TestMediaRecorder, performance: runtimePerformance,
  cancelAnimationFrame: id => runtimeWindow.cancelAnimationFrame(id),
  AudioWorkletNode: class { constructor(...args) { return new runtimeWindow.AudioWorkletNode(...args); } },
  Float32Array,
  createEl: (tag, opts) => {
    if (tag === 'canvas' && previewCanvas) {
      if (opts?.cls && typeof previewCanvas.addClass === 'function') {
        previewCanvas.addClass(...String(opts.cls).split(' ').filter(Boolean));
      }
      if (opts?.attr && typeof previewCanvas.setAttribute === 'function') {
        for (const [k, v] of Object.entries(opts.attr)) previewCanvas.setAttribute(k, v);
      }
      return previewCanvas;
    }
    return new Element(tag, typeof opts === 'string' ? { cls: opts } : opts);
  },
  createDiv: opts => new Element('div', opts),
  createSpan: opts => new Element('span', opts),
  createFragment: () => new Element('fragment'),
  activeDocument: {
    createElement: tag => tag === 'canvas' ? previewCanvas : new Element(tag),
    createDocumentFragment: () => new Element('fragment'),
    documentElement: { style: { setProperty() {} } },
  },
};
vm.runInNewContext(output, sandboxContext);
const { SparkMemoPlugin, SparkMemoSettingTab, JournalCaptureView, CalendarPickerModal, ShareCardModal, DEFAULT_SETTINGS, normalizeLanguage, setLanguage, currentLocale, t } = loaded.exports;
const plain = value => JSON.parse(JSON.stringify(value));

function setup(overrides = {}) {
  hostLanguage = 'zh'; legacyHost = false; momentLanguage = 'zh-cn';
  const plugin = {
    settings: { ...DEFAULT_SETTINGS, ...overrides }, saved: [],
    activateCaptureView() { throw Error('Settings must not recreate capture views'); },
    async saveSettings() { this.saved.push(plain(this.settings)); setLanguage(this.settings.language); },
  };
  const app = { vault: {
    config: { attachmentFolderPath: 'Attachments' },
    getAllFolders: () => [new TFolder('Photos'), new TFolder('Audio')],
  } };
  setLanguage(plugin.settings.language);
  const tab = new SparkMemoSettingTab(app, plugin);
  tab.display();
  return { tab, plugin, app, root: tab.containerEl };
}
const tabs = root => root.querySelectorAll('[role="tab"]');
const rows = root => root.querySelectorAll('.setting-item').map(el => el.setting);
const row = (root, name) => { const found = rows(root).find(item => item.name === name); assert.ok(found, name); return found; };
const control = item => item.controlEl.children.find(el => el.component)?.component;

test('defaults and invalid preferences preserve the system-language behavior', () => {
  assert.equal(DEFAULT_SETTINGS.language, 'system');
  for (const value of [undefined, null, 'system', 'fr', '', 7]) assert.equal(normalizeLanguage(value), 'system');
  assert.equal(normalizeLanguage('en'), 'en'); assert.equal(normalizeLanguage('zh'), 'zh');
  setLanguage('system'); hostLanguage = 'zh-TW'; assert.equal(currentLocale(), 'zh-TW');
  hostLanguage = 'fr'; assert.equal(currentLocale(), 'en');
});
test('manual language overrides host language without changing global locales', () => {
  setup();
  setLanguage('en'); assert.equal(currentLocale(), 'en'); assert.equal(t('settings.tabs.general'), 'General');
  assert.equal(hostLanguage, 'zh'); assert.equal(momentLanguage, 'zh-cn');
  hostLanguage = 'en'; setLanguage('zh'); assert.equal(t('settings.tabs.general'), '通用');
  assert.equal(t('missing.translation'), 'missing.translation');
  assert.equal(t('notice.writeFailed', { error: 'sentinel' }).includes('sentinel'), true);
});
test('older Obsidian falls back to moment language only in system mode', () => {
  setup(); legacyHost = true; setLanguage('system');
  assert.equal(currentLocale(), 'zh'); momentLanguage = 'en'; assert.equal(currentLocale(), 'en');
  setLanguage('zh'); assert.equal(currentLocale(), 'zh'); legacyHost = false;
});
test('four tabs render in order with General initially selected', () => {
  const { root } = setup();
  assert.deepEqual(tabs(root).map(el => el.textContent), ['通用', '存储位置', '配置', '关于']);
  assert.equal(tabs(root)[0].getAttribute('aria-selected'), 'true');
  assert.deepEqual(rows(root).map(item => item.name), ['语言', '日记标题', '标题层级']);
});
test('declarative groups index every editable setting in every language without reading vault data', () => {
  for (const language of ['zh', 'zh-TW', 'en', 'ja']) {
    const { tab, plugin, app } = setup({ language });
    app.vault.getAllFolders = () => { throw Error('Search indexing must not scan vault folders'); };
    const before = plain(plugin.settings);
    const groups = tab.getSettingDefinitions();
    assert.deepEqual(plain(groups.map(group => group.heading)),
      ['general', 'storage', 'configuration', 'about'].map(key => t(`settings.tabs.${key}`)));
    const indexed = groups.flatMap(group => group.items).filter(item => item.searchable !== false);
    assert.equal(indexed.length, 15);
    assert.equal(new Set(indexed.map(item => item.name)).size, 15);
    assert.ok(indexed.every(item => !item.name.startsWith('settings.')));
    assert.deepEqual(plain(indexed.filter(item => item.control).map(item => item.control.key).sort()), [
      'autoTimestamp', 'imageCompressionEnabled', 'imageCompressionMaxSize', 'imageCompressionQuality',
      'imageTimeCheck', 'readonlyTimestamps', 'targetHeading', 'timestampBgColor', 'timestampColor', 'timestampPattern',
    ]);
    for (const key of ['language', 'headingLevel', 'imageFolder', 'recordingFolder']) {
      assert.equal(typeof indexed.find(item => item.name === t(`settings.${key === 'language' ? 'language' : key}.name`)).render, 'function');
    }
    assert.equal(plugin.saved.length, 0); assert.deepEqual(plain(plugin.settings), before);
  }
});
test('native bound controls retain validation, normalization and saveSettings side effects', async () => {
  const { tab, plugin } = setup();
  for (const [key, value, expected] of [
    ['targetHeading', '  ', 'Memo'], ['targetHeading', '  Thoughts  ', 'Thoughts'],
    ['timestampColor', '#112233', '#112233'], ['timestampBgColor', '#445566', '#445566'],
    ['readonlyTimestamps', false, false], ['autoTimestamp', false, false],
    ['imageCompressionEnabled', false, false], ['imageTimeCheck', false, false],
    ['imageCompressionQuality', 0.65, 0.65], ['imageCompressionMaxSize', '2560', 2560],
    ['imageCompressionMaxSize', '-4', 0], ['timestampPattern', '\\d{1,2}:\\d{2}', '\\d{1,2}:\\d{2}'],
  ]) {
    const saves = plugin.saved.length; await tab.setControlValue(key, value);
    assert.equal(plugin.settings[key], expected); assert.equal(plugin.saved.length, saves + 1);
  }
  assert.equal(tab.getControlValue('imageCompressionMaxSize'), '0');
  const saves = plugin.saved.length;
  const before = plain(plugin.settings);
  await tab.setControlValue('timestampPattern', '[');
  await tab.setControlValue('readonlyTimestamps', 'false');
  await tab.setControlValue('notASetting', true);
  assert.equal(plugin.saved.length, saves); assert.deepEqual(plain(plugin.settings), before);
  const pattern = tab.getSettingDefinitions().flatMap(group => group.items).find(item => item.control?.key === 'timestampPattern');
  assert.ok(pattern.control.validate('[')); assert.equal(pattern.control.validate('\\d{2}:\\d{2}'), undefined);
});
test('native custom rows retain menu and folder behavior and rerender without duplicating previews or About', async () => {
  const { tab, plugin } = setup();
  const originalVersionCheck = obsidian.requireApiVersion;
  try {
    obsidian.requireApiVersion = version => version === '1.13.0';
    let updates = 0; tab.update = () => { updates++; };
    let indexed = tab.getSettingDefinitions().flatMap(group => group.items);
    const language = indexed.find(item => item.name === t('settings.language.name'));
    const languageRow = new Setting(new Element()).setName(language.name); language.render(languageRow);
    await control(languageRow).buttonEl.click(); await Menu.latest.choose('English');
    assert.equal(plugin.settings.language, 'en'); assert.equal(updates, 1);
    indexed = tab.getSettingDefinitions().flatMap(group => group.items);
    assert.ok(indexed.some(item => item.name === 'Language'));
    const folder = indexed.find(item => item.name === t('settings.imageFolder.name'));
    const folderRow = new Setting(new Element()).setName(folder.name); folder.render(folderRow);
    await folderRow.controlEl.children.find(el => el.tagName === 'input').component.change('  Photos  ');
    assert.equal(plugin.settings.imageFolder, 'Photos');
    for (const definition of indexed.filter(item => item.searchable === false &&
      [t('settings.preview.label'), t('app.name')].includes(item.name))) {
      const setting = new Setting(new Element());
      definition.render(setting); const text = setting.settingEl.textContent;
      const childCount = setting.settingEl.children.length;
      definition.render(setting);
      assert.equal(setting.settingEl.textContent, text); assert.equal(setting.settingEl.children.length, childCount);
    }
  } finally { obsidian.requireApiVersion = originalVersionCheck; }
});
test('daily note location is translated, explanatory only, and leads the storage tab', async () => {
  const expected = [
    ['zh', '每日笔记存放位置', 'Memo 保存在 Obsidian 的每日笔记（Daily Note）中，存放位置跟随每日笔记的设置。'],
    ['zh-TW', '每日筆記存放位置', 'Memo 儲存在 Obsidian 的每日筆記（Daily Note）中，存放位置依照每日筆記的設定。'],
    ['en', 'Daily note location', 'Memos are saved in Obsidian daily notes, following the daily note folder settings.'],
    ['ja', 'デイリーノートの保存先', 'Memo は Obsidian のデイリーノートに保存され、保存先はデイリーノートの設定に従います。'],
  ];
  for (const [language, name, description] of expected) {
    const { root, plugin } = setup({ language });
    const settings = plain(plugin.settings);
    await tabs(root)[1].click();
    const info = rows(root)[0];
    assert.equal(info.name, name);
    assert.equal(info.desc, description);
    assert.equal(info.controlEl.children.length, 0);
    assert.deepEqual(rows(root).map(item => item.name), [name, t('settings.imageFolder.name'), t('settings.recordingFolder.name')]);
    assert.equal(plugin.saved.length, 0);
    assert.deepEqual(plain(plugin.settings), settings);
    assert.ok(root.classes.has('jp-no-tooltip'));
    assert.equal(info.settingEl.getAttribute('title'), undefined);
  }
});
test('tab switching remembers selection without saving settings', async () => {
  const { tab, root, plugin } = setup();
  await tabs(root)[1].click(); tab.display();
  assert.equal(tabs(root)[1].getAttribute('aria-selected'), 'true');
  assert.deepEqual(rows(root).map(item => item.name), ['每日笔记存放位置', '图片存放位置', '录音存放位置']);
  assert.equal(root.querySelector('.jp-settings-preview'), null);
  assert.equal(plugin.saved.length, 0);
});
test('keyboard navigation wraps and keeps focus and accessibility state together', () => {
  const { root } = setup();
  assert.equal(tabs(root)[0].key('ArrowLeft').prevented, true);
  assert.equal(focused, tabs(root)[3]);
  tabs(root)[3].key('Home'); assert.equal(focused, tabs(root)[0]);
  tabs(root)[0].key('End'); assert.equal(focused, tabs(root)[3]);
  tabs(root)[3].key('ArrowRight'); assert.equal(focused, tabs(root)[0]);
  assert.equal(root.querySelector('[role="tabpanel"]').getAttribute('aria-labelledby'), tabs(root)[0].getAttribute('id'));
});
test('language menu shows five options with the current choice checked', async () => {
  const { root } = setup(); const button = root.querySelector('.jp-settings-select');
  await button.click();
  assert.deepEqual(Menu.latest.items.map(item => item.title), ['跟随 Obsidian', '简体中文', '繁體中文', 'English', '日本語']);
  assert.deepEqual(Menu.latest.items.map(item => item.checked), [true, false, false, false, false]);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  await Menu.latest.choose('跟随 Obsidian'); assert.equal(button.getAttribute('aria-expanded'), 'false');
});
test('language change persists and refreshes settings without changing other values or recreating capture views', async () => {
  const { root, plugin } = setup({ imageFolder: 'Photos', timestampColor: '#123456' });
  const before = plain(plugin.settings);
  await root.querySelector('.jp-settings-select').click();
  await Menu.latest.choose('English');
  assert.equal(plugin.saved.length, 1); assert.equal(plugin.saved[0].language, 'en');
  assert.deepEqual(plain(plugin.settings), { ...before, language: 'en' });
  assert.deepEqual(tabs(root).map(el => el.textContent), ['General', 'Storage locations', 'Configuration', 'About']);
  assert.equal(hostLanguage, 'zh'); assert.equal(momentLanguage, 'zh-cn');
  await root.querySelector('.jp-settings-select').click(); await Menu.latest.choose('Follow Obsidian');
  assert.equal(tabs(root)[0].textContent, '通用');
});
test('failed language save restores preference and leaves the current interface unchanged', async () => {
  const { root, plugin } = setup(); plugin.saveSettings = async () => { throw Error('Disk full'); };
  await root.querySelector('.jp-settings-select').click();
  await assert.rejects(Menu.latest.choose('English'), /Disk full/);
  assert.equal(plugin.settings.language, 'system'); assert.equal(currentLocale(), 'zh');
  assert.equal(tabs(root)[0].textContent, '通用');
});
test('heading level remains editable through six themed-menu options', async () => {
  const { root, plugin } = setup();
  await control(row(root, '标题层级')).buttonEl.click();
  assert.equal(Menu.latest.items.length, 6); assert.equal(Menu.latest.items[1].checked, true);
  await Menu.latest.choose('H3  ###'); assert.equal(plugin.settings.headingLevel, 3);
  assert.equal(plugin.saved.length, 1);
});
test('timestamp settings retain color, toggle, regular-expression validation and preview', async () => {
  const { root, plugin } = setup(); await tabs(root)[2].click();
  await control(row(root, t('settings.timestampColor.name'))).change('#ffffff');
  await control(row(root, t('settings.timestampBgColor.name'))).change('#000000');
  await control(row(root, t('settings.readonly.name'))).change(false);
  await control(row(root, t('settings.autoTimestamp.name'))).change(false);
  assert.equal(plugin.settings.timestampColor, '#ffffff'); assert.equal(plugin.settings.timestampBgColor, '#000000');
  assert.equal(plugin.settings.readonlyTimestamps, false); assert.equal(plugin.settings.autoTimestamp, false);
  const pattern = control(row(root, t('settings.pattern.name')));
  const before = plugin.settings.timestampPattern; const saves = plugin.saved.length;
  await pattern.change('['); assert.equal(plugin.settings.timestampPattern, before); assert.equal(plugin.saved.length, saves);
  assert.ok(notices.at(-1).includes('无效'));
  await pattern.change('\\d{1,2}:\\d{2}'); assert.equal(plugin.settings.timestampPattern, '\\d{1,2}:\\d{2}');
  assert.ok(root.querySelector('.jp-settings-preview').textContent.includes('07:31'));
});
test('storage and configuration preserve saved values, paths and all image controls', async () => {
  const { root, plugin } = setup({ imageFolder: 'Photos', recordingFolder: 'Audio', imageCompressionQuality: 0.65 });
  await tabs(root)[1].click();
  assert.equal(rows(root).length, 3);
  assert.deepEqual(rows(root).filter(item => item.heading), []);
  const image = control(row(root, t('settings.imageFolder.name')));
  assert.equal(image.value, 'Photos'); assert.equal(image.placeholder, 'Attachments');
  await image.change('  Pictures  '); assert.equal(plugin.settings.imageFolder, 'Pictures');
  assert.equal(control(row(root, t('settings.recordingFolder.name'))).value, 'Audio');
  await tabs(root)[2].click();
  assert.deepEqual(rows(root).filter(item => item.heading).map(item => item.name), [t('settings.timestamp.heading'), t('settings.media.images')]);
  assert.equal(rows(root).length, 11);
  assert.equal(control(row(root, t('settings.compressionQuality.name'))).value, 0.65);
  await control(row(root, t('settings.imageCompression.name'))).change(false);
  await control(row(root, t('settings.compressionQuality.name'))).change(0.9);
  await control(row(root, t('settings.compressionMaxSize.name'))).change('1280');
  await control(row(root, t('settings.imageTimeCheck.name'))).change(false);
  assert.equal(plugin.settings.imageCompressionEnabled, false); assert.equal(plugin.settings.imageCompressionQuality, 0.9);
  assert.equal(plugin.settings.imageCompressionMaxSize, 1280); assert.equal(plugin.settings.imageTimeCheck, false);
});
test('folder picker keeps existing selection and fallback semantics', async () => {
  const { root, plugin, app, tab } = setup(); await tabs(root)[1].click();
  const image = row(root, t('settings.imageFolder.name'));
  await image.controlEl.children.find(el => el.component?.buttonEl).click();
  assert.deepEqual(plain(FuzzySuggestModal.latest.getItems()), ['/', 'Audio', 'Photos']);
  FuzzySuggestModal.latest.onChooseItem('/'); await Promise.resolve();
  assert.equal(plugin.settings.imageFolder, '/'); assert.equal(control(image).value, '/');
  app.vault.config.attachmentFolderPath = '.'; tab.display();
  assert.equal(control(row(root, t('settings.imageFolder.name'))).placeholder, t('settings.attachmentFolder.sameAsNote'));
});
test('About centers title, compact version and three buttons without setting-row cards', async () => {
  const { root, plugin } = setup(); await tabs(root)[3].click();
  assert.equal(rows(root).length, 0);
  assert.equal(root.querySelector('.jp-settings-about-title').textContent, 'Spark Memo');
  assert.equal(root.querySelector('.jp-settings-about-version').textContent, 'v0.2.6 · 构建 test-build');
  assert.deepEqual(root.querySelectorAll('.jp-settings-about-btn').map(e => e.textContent), ['', '', '']);
  assert.equal(root.querySelector('.jp-settings-about-actions').children.length, 3);
  assert.equal(root.querySelector('.jp-settings-about').textContent.includes('https://'), false);
  assert.equal(plugin.saved.length, 0); assert.equal(root.querySelector('.jp-settings-version'), null);
});
test('email icon preserves existing links and only opens a localized contact dialog', async () => {
  for (const language of ['zh', 'zh-TW', 'en', 'ja']) {
    clipboardWrites.length = 0; openedUrls.length = 0;
    const { root, plugin } = setup({ language });
    await tabs(root)[3].click();
    assert.deepEqual(root.querySelectorAll('a').map(e => e.getAttribute('href')),
      ['https://github.com/houjoe0829/sparkmemo', 'https://x.com/houjoe1']);
    const button = root.querySelector('.jp-settings-about-email');
    assert.equal(button.getAttribute('type'), 'button');
    assert.equal(button.getAttribute('aria-label'), t('settings.contact.title'));
    assert.equal(button.getAttribute('aria-haspopup'), 'dialog');
    assert.equal(button.getAttribute('title'), undefined);
    assert.equal(button.children[0].icon, 'mail');
    await button.click();
    const modal = TestModal.latest;
    assert.equal(modal.titleEl.textContent, t('settings.contact.title'));
    assert.equal(modal.contentEl.querySelector('.jp-email-contact-description').textContent, t('settings.contact.description'));
    assert.equal(modal.contentEl.querySelector('.jp-email-contact-address').textContent, 'houqiao829@gmail.com');
    assert.deepEqual(modal.contentEl.querySelectorAll('button').map(e => e.textContent),
      [t('settings.contact.copy'), t('settings.contact.open')]);
    assert.ok(modal.modalEl.classes.has('jp-no-tooltip'));
    assert.ok(modal.modalEl.classes.has('jp-email-contact-modal'));
    assert.equal(clipboardWrites.length, 0); assert.equal(openedUrls.length, 0);
    assert.equal(plugin.saved.length, 0);
    modal.close(); assert.equal(modal.contentEl.children.length, 0);
    modal.open(); assert.equal(modal.contentEl.querySelectorAll('button').length, 2);
    modal.close();
  }
});
test('copy contact email writes the exact address and reports success without opening email', async () => {
  clipboardWrites.length = 0; openedUrls.length = 0;
  const { root } = setup(); await tabs(root)[3].click();
  await root.querySelector('.jp-settings-about-email').click();
  const modal = TestModal.latest;
  await modal.contentEl.querySelectorAll('button')[0].click();
  assert.deepEqual(clipboardWrites, ['houqiao829@gmail.com']);
  assert.equal(notices.at(-1), '邮箱地址已复制');
  assert.equal(openedUrls.length, 0); assert.equal(modal.opened, true);
  modal.close();
});
test('copy failure keeps the selectable address and does not claim success or launch email', async () => {
  clipboardWrites.length = 0; openedUrls.length = 0;
  const { root } = setup(); await tabs(root)[3].click();
  await root.querySelector('.jp-settings-about-email').click();
  const modal = TestModal.latest;
  clipboardError = Error('Clipboard denied');
  try { await modal.contentEl.querySelectorAll('button')[0].click(); }
  finally { clipboardError = null; }
  assert.equal(notices.at(-1), t('settings.contact.copyFailed'));
  assert.equal(clipboardWrites.length, 0); assert.equal(openedUrls.length, 0);
  assert.equal(modal.contentEl.querySelector('.jp-email-contact-address').textContent, 'houqiao829@gmail.com');
  assert.equal(modal.opened, true); modal.close();
});
test('open email action uses mailto with only the recipient and never sends or copies automatically', async () => {
  clipboardWrites.length = 0; openedUrls.length = 0;
  const { root } = setup(); await tabs(root)[3].click();
  await root.querySelector('.jp-settings-about-email').click();
  const modal = TestModal.latest;
  await modal.contentEl.querySelectorAll('button')[1].click();
  assert.deepEqual(openedUrls, [{ url: 'mailto:houqiao829@gmail.com', target: '_blank' }]);
  assert.equal(clipboardWrites.length, 0); modal.close();
});
test('email launch errors are localized and preserve the manual copy fallback', async () => {
  openedUrls.length = 0;
  const { root } = setup(); await tabs(root)[3].click();
  await root.querySelector('.jp-settings-about-email').click();
  const modal = TestModal.latest;
  emailOpenError = Error('No mail handler');
  try { await modal.contentEl.querySelectorAll('button')[1].click(); }
  finally { emailOpenError = null; }
  assert.equal(openedUrls.length, 0);
  assert.equal(notices.at(-1), t('settings.contact.openFailed'));
  assert.equal(modal.contentEl.querySelectorAll('button').length, 2); modal.close();
});
test('email icon and dialog use scoped styles while retaining the existing brand icon treatment', () => {
  const css = assertionCss(path.join(root, 'styles.css'));
  assert.match(css, /\.jp-settings \.jp-settings-about-icon \.svg-icon\s*\{[^}]*stroke:\s*none;/s);
  assert.match(css, /\.jp-settings \.jp-settings-about-email \.svg-icon\s*\{[^}]*fill:\s*none;[^}]*stroke:\s*currentColor;/s);
  assert.match(css, /\.jp-email-contact-address\s*\{[^}]*user-select:\s*text;/s);
  const addressRule = css.match(/\.jp-email-contact-address\s*\{([^}]*)\}/)[1];
  assert.doesNotMatch(addressRule, /padding\s*:|border(?:-radius)?\s*:|background(?:-color)?\s*:/);
  assert.match(css, /\.jp-email-contact-actions\s*\{[^}]*flex-wrap:\s*wrap;/s);
});
test('About title reuses the product sparkle beside the smaller name without extra labels or settings writes', async () => {
  for (const language of ['zh', 'zh-TW', 'en', 'ja']) {
    const { root, plugin } = setup({ language });
    await tabs(root)[3].click();
    const title = root.querySelector('.jp-settings-about-title');
    const icon = title.children[0];
    assert.equal(title.children.length, 2);
    assert.ok(icon.classes.has('jp-settings-about-product-icon'));
    assert.equal(icon.icon, 'sparkle');
    assert.equal(icon.icon, JournalCaptureView.prototype.getIcon());
    assert.equal(icon.getAttribute('aria-hidden'), 'true');
    assert.equal(icon.getAttribute('title'), undefined);
    assert.equal(icon.getAttribute('aria-label'), undefined);
    assert.ok(title.children[1].classes.has('jp-settings-about-title-text'));
    assert.equal(title.children[1].textContent, 'Spark Memo');
    assert.equal(title.textContent, 'Spark Memo');
    assert.equal(plugin.saved.length, 0);
  }
  const css = assertionCss(path.join(root, 'styles.css'));
  const titleRule = css.match(/\.jp-settings \.jp-settings-about-title\s*\{([^}]*)\}/)[1];
  assert.match(titleRule, /font-size:\s*24px;/);
  assert.match(titleRule, /display:\s*flex;/);
  assert.match(titleRule, /align-items:\s*center;/);
  assert.match(titleRule, /justify-content:\s*center;/);
  assert.match(titleRule, /gap:\s*8px;/);
  assert.match(css, /\.jp-settings \.jp-settings-about-product-icon \.svg-icon\s*\{[^}]*width:\s*24px;[^}]*height:\s*24px;/s);
});

test('regrouping renders every existing setting exactly once and never migrates saved values', async () => {
  for (const language of ['zh', 'zh-TW', 'en', 'ja']) {
    const { root, plugin } = setup({ language, targetHeading: 'Journal', headingLevel: 3,
      imageFolder: 'Photos', recordingFolder: 'Audio', imageCompressionQuality: 0.65, futureSetting: 'keep' });
    const before = plain(plugin.settings);
    const groups = [
      ['settings.language.name', 'settings.targetHeading.name', 'settings.headingLevel.name'],
      ['settings.dailyNote.name', 'settings.imageFolder.name', 'settings.recordingFolder.name'],
      ['settings.timestampColor.name', 'settings.timestampBgColor.name', 'settings.readonly.name',
        'settings.autoTimestamp.name', 'settings.pattern.name', 'settings.imageCompression.name',
        'settings.compressionQuality.name', 'settings.compressionMaxSize.name', 'settings.imageTimeCheck.name'],
    ];
    const rendered = [];
    for (let index = 0; index < groups.length; index++) {
      await tabs(root)[index].click();
      const names = rows(root).filter(item => !item.heading).map(item => item.name);
      assert.deepEqual(names, groups[index].map(key => t(key)));
      rendered.push(...names);
    }
    assert.equal(new Set(rendered).size, rendered.length);
    assert.ok(root.querySelector('.jp-settings-preview'));
    assert.deepEqual(plain(plugin.settings), before);
    assert.equal(plugin.saved.length, 0);
  }
});
test('opening every tab does not alter a legacy configuration', async () => {
  const legacy = plain(DEFAULT_SETTINGS); delete legacy.language;
  const { root, plugin } = setup(legacy); const before = plain(plugin.settings);
  for (let index = 0; index < 4; index++) await tabs(root)[index].click();
  assert.deepEqual(plain(plugin.settings), before); assert.equal(plugin.saved.length, 0);
  assert.equal(plugin.settings.language, 'system');
});
test('actual plugin load merges old settings without writing or losing custom values', async () => {
  setup();
  const plugin = new SparkMemoPlugin({});
  plugin.loadData = async () => ({ targetHeading: 'Journal', timestampColor: '#123456', futureSetting: 'keep' });
  plugin.saveData = async () => { throw Error('Loading must not write settings'); };
  await plugin.loadSettings();
  assert.equal(plugin.settings.language, 'system'); assert.equal(currentLocale(), 'zh');
  assert.equal(plugin.settings.targetHeading, 'Journal'); assert.equal(plugin.settings.timestampColor, '#123456');
  assert.equal(plugin.settings.futureSetting, 'keep');
});
test('actual plugin loads explicit or invalid language preferences safely', async () => {
  setup();
  const plugin = new SparkMemoPlugin({});
  plugin.loadData = async () => ({ language: 'en' });
  await plugin.loadSettings(); assert.equal(currentLocale(), 'en');
  plugin.loadData = async () => ({ language: 'unsupported' });
  await plugin.loadSettings(); assert.equal(plugin.settings.language, 'system'); assert.equal(currentLocale(), 'zh');
});
test('actual plugin save persists language and retains the existing editor refresh', async () => {
  setup(); let refreshes = 0; let saved;
  const plugin = new SparkMemoPlugin({ workspace: { iterateAllLeaves() { refreshes++; } } });
  plugin.loadData = async () => ({ imageFolder: 'Pictures' });
  plugin.saveData = async value => { saved = plain(value); };
  await plugin.loadSettings(); plugin.settings.language = 'en';
  await plugin.saveSettings();
  assert.equal(saved.language, 'en'); assert.equal(saved.imageFolder, 'Pictures');
  assert.equal(currentLocale(), 'en'); assert.equal(refreshes, 1);
  assert.equal(hostLanguage, 'zh'); assert.equal(momentLanguage, 'zh-cn');
});

function statsView(language = 'zh') {
  setup(); setLanguage(language);
  const calls = [];
  // Exercise the real stats scaffold without creating or reading a daily note.
  const view = Object.create(JournalCaptureView.prototype);
  view.statsPaneEl = new Element();
  view.app = { setting: {
    open() { calls.push('open'); },
    openTabById(id) { calls.push(`tab:${id}`); },
  } };
  view.plugin = { manifest: { id: 'spark-memo' } };
  view.buildStatsPane();
  return { view, calls, button: view.statsPaneEl.querySelector('.jp-stats-settings-btn') };
}
test('stats settings button occupies the existing left spacer and retains year/body structure', () => {
  const { view, button, calls } = statsView();
  assert.ok(button); assert.equal(button.tagName, 'button');
  assert.equal(button.getAttribute('type'), 'button'); assert.equal(button.icon, 'settings');
  assert.equal(view.statsToolbarEl.children[0].children[0], button);
  assert.ok(view.statsToolbarEl.children[0].classes.has('jp-stats-toolbar-spacer'));
  assert.equal(view.statsToolbarEl.children[1], view.statsYearLabelEl);
  assert.equal(view.statsYearLabelEl.textContent, '2026 年');
  assert.equal(view.statsPaneEl.children[1], view.statsBodyEl);
  assert.equal(view.statsToolbarEl.children.length, 2); assert.deepEqual(calls, []);
});
test('stats settings background is transparent until hover, scoped above host button defaults without changing focus or dimensions', () => {
  const css = assertionCss(path.join(root, 'styles.css'));
  const baseBlocks = [...css.matchAll(/\.jp-stats-toolbar \.jp-stats-settings-btn\s*\{([^}]*)\}/g)].map(m => m[1]);
  const base = baseBlocks.join('\n');
  const hover = css.match(/\.jp-stats-toolbar \.jp-stats-settings-btn:hover\s*\{([^}]*)\}/)[1];
  const focus = css.match(/\.jp-stats-toolbar \.jp-stats-settings-btn:focus-visible\s*\{([^}]*)\}/)[1];
  assert.match(base, /background:\s*transparent;/);
  assert.match(hover, /background:\s*var\(--background-modifier-hover\);/);
  assert.match(base, /width:\s*28px;/);
  assert.match(base, /height:\s*100%;/);
  assert.match(base, /padding:\s*0;/);
  assert.match(focus, /outline:\s*2px solid var\(--interactive-accent\);/);
  assert.match(css, /\.is-mobile \.jp-stats-toolbar \.jp-stats-settings-btn\s*\{[^}]*width:\s*32px;/s);
  assert.deepEqual(hover.trim().split('\n').map(line => line.trim()), ['background: var(--background-modifier-hover);']);
});

test('stats settings button opens Obsidian settings before targeting Spark Memo', async () => {
  const { view, calls, button } = statsView();
  const body = view.statsBodyEl; const year = view.statsYearLabelEl;
  await button.click();
  assert.deepEqual(calls, ['open', 'tab:spark-memo']);
  assert.equal(view.statsBodyEl, body); assert.equal(view.statsYearLabelEl, year);
});
test('stats settings button has localized accessibility labels without hover tooltips', () => {
  const chinese = statsView('zh').button;
  const english = statsView('en').button;
  assert.equal(chinese.getAttribute('aria-label'), '打开 Spark Memo 设置');
  assert.equal(english.getAttribute('aria-label'), 'Open Spark Memo settings');
  assert.equal(chinese.getAttribute('title'), undefined); assert.equal(english.getAttribute('title'), undefined);
  assert.equal(chinese.getAttribute('data-tooltip-position'), undefined);
});
test('stats settings entry tolerates unavailable internal settings APIs', async () => {
  const { view, button } = statsView();
  view.app = {}; await assert.doesNotReject(button.click());
  view.app = { setting: {} }; await assert.doesNotReject(button.click());
});

test('traditional Chinese and Japanese selections persist and localize all four settings tabs', async () => {
  for (const [name, locale, expected] of [
    ['繁體中文', 'zh-TW', ['通用', '儲存位置', '設定', '關於']],
    ['日本語', 'ja', ['一般', '保存先', '設定', '情報']],
  ]) {
    const { root, plugin, tab } = setup({ imageFolder: 'Photos', recordingFolder: 'Audio' });
    const before = plain(plugin.settings);
    await root.querySelector('.jp-settings-select').click(); await Menu.latest.choose(name);
    assert.equal(plugin.saved[0].language, locale); assert.equal(currentLocale(), locale);
    assert.deepEqual(plain(plugin.settings), { ...before, language: locale });
    assert.deepEqual(tabs(root).map(el => el.textContent), expected);
    for (let i = 1; i < 4; i++) {
      await tabs(root)[i].click();
      assert.equal(tabs(root)[i].getAttribute('aria-selected'), 'true');
      assert.ok(!root.textContent.includes('settings.'));
    }
    tab.display(); assert.equal(tabs(root)[3].getAttribute('aria-selected'), 'true');
    assert.equal(hostLanguage, 'zh'); assert.equal(momentLanguage, 'zh-cn');
  }
});
test('failed new-language saves leave preferences and UI untouched', async () => {
  for (const name of ['繁體中文', '日本語']) {
    const { root, plugin } = setup(); plugin.saveSettings = async () => { throw Error('Disk full'); };
    await root.querySelector('.jp-settings-select').click();
    await assert.rejects(Menu.latest.choose(name), /Disk full/);
    assert.equal(plugin.settings.language, 'system'); assert.equal(currentLocale(), 'zh');
    assert.equal(tabs(root)[0].textContent, '通用');
  }
});

test('real calendar rendering uses plugin-specific month and weekday formats without altering host moment', async () => {
  const moment = require('moment');
  require('moment/locale/zh-cn'); require('moment/locale/zh-tw'); require('moment/locale/ja');
  const stub = obsidian.moment;
  try {
    obsidian.moment = moment;
    for (const [locale, title, weekdays] of [
      ['zh', '2026年1月', ['日', '一', '二', '三', '四', '五', '六']],
      ['zh-TW', '2026年1月', ['日', '一', '二', '三', '四', '五', '六']],
      ['ja', '2026年1月', ['日', '月', '火', '水', '木', '金', '土']],
      ['en', 'January 2026', ['S', 'M', 'T', 'W', 'T', 'F', 'S']],
    ]) {
      setup(); moment.locale(locale === 'en' ? 'zh-cn' : 'en');
      const original = moment.locale(); setLanguage(locale);
      const modal = Object.create(CalendarPickerModal.prototype);
      modal.contentEl = new Element(); modal.selected = moment('2026-01-15');
      modal.viewMonth = modal.selected.clone().startOf('month');
      modal.getMonthEntryDays = async () => new Set(['2026-01-15']);
      const picks = []; modal.onPick = date => picks.push(date.format('YYYY-MM-DD')); modal.close = () => {};
      await modal.renderMonth();
      assert.equal(modal.contentEl.querySelector('.jp-cal-title').textContent, title);
      assert.deepEqual(modal.contentEl.querySelectorAll('.jp-cal-weekday').map(el => el.textContent), weekdays);
      const cells = modal.contentEl.querySelectorAll('.jp-cal-cell').filter(el => !el.classes.has('is-empty'));
      assert.equal(cells.length, 31); assert.ok(cells[14].classes.has('has-entries'));
      await cells[14].click(); assert.deepEqual(picks, ['2026-01-15']);
      assert.equal(moment.locale(), original);
    }
  } finally { obsidian.moment = stub; }
});
test('stats rendering separates 萬/万 units and localizes heatmap dates independently of host language', () => {
  const moment = require('moment');
  const stub = obsidian.moment;
  try {
    obsidian.moment = moment;
    for (const [locale, unit, month, firstDate] of [
      ['zh', '万', '1月', '2026年1月1日'], ['zh-TW', '萬', '1月', '2026年1月1日'],
      ['ja', '万', '1月', '2026年1月1日'], ['en', 'words', 'Jan', 'Jan 1, 2026'],
    ]) {
      setup(); moment.locale(locale === 'en' ? 'zh-cn' : 'en');
      const original = moment.locale(); setLanguage(locale);
      const view = Object.create(JournalCaptureView.prototype);
      view.statsBodyEl = new Element(); view.statsLocationCount = 1;
      view.allTimeStats = { totalWords: 32000, writingDays: 1, totalEntries: 1, longestStreak: 1, yearsWithData: [2026] };
      view.allYearStats = new Map([[2026, { year: 2026, totalWords: 32000, totalEntries: 1,
        totalAudios: 0, writingDays: 1, dailyMap: new Map([['2026-01-01', { entryCount: 1, wordCount: 32000 }]]) }]]);
      view.renderStatsContent();
      assert.equal(view.statsBodyEl.querySelector('.jp-stats-hero-unit').textContent, unit);
      assert.equal(view.statsBodyEl.querySelector('.jp-stats-monthlabel').textContent, month);
      const cells = view.statsBodyEl.querySelectorAll('.jp-stats-cell').filter(el => el.getAttribute('title'));
      assert.equal(cells.length, 365); assert.ok(cells[0].getAttribute('title').startsWith(firstDate));
      assert.equal(view.statsBodyEl.querySelector('.jp-stats-hero-num').textContent, locale === 'en' ? '32K' : '3.2');
      assert.ok(view.statsBodyEl.querySelector('.jp-stats-footer').textContent.includes(
        locale === 'zh' || locale === 'zh-TW' ? '32000' : '32,000'));
      assert.equal(moment.locale(), original);
    }
  } finally { obsidian.moment = stub; }
});

test('annual word totals preserve exact digits, grouping rules and audio summaries', () => {
  for (const locale of ['zh', 'zh-TW', 'en', 'ja']) {
    setup(); setLanguage(locale);
    for (const words of [0, 999, 1000, 9999, 123456, 1234567]) {
      for (const audios of [0, 2]) {
        const view = Object.create(JournalCaptureView.prototype);
        view.statsBodyEl = new Element();
        view.renderStatsHeatmap = () => {};
        view.renderStatsHeatmapSection(2026, {
          writingDays: 1234, totalWords: words, totalEntries: 12345, totalAudios: audios,
        });
        const wordText = locale === 'zh' || locale === 'zh-TW'
          ? String(words) : words.toLocaleString(locale === 'en' ? 'en-US' : 'ja-JP');
        assert.equal(view.statsBodyEl.querySelector('.jp-stats-footer').textContent,
          t('stats.footerSummary', { days: '1234', words: wordText, entries: '12345' })
          + (audios ? t('stats.footerAudioSuffix', { count: String(audios) }) : ''),
          `${locale}:${words}:${audios}`);
      }
    }
  }
});

test('select menus use the owning settings document in a separate window', async () => {
  const { root } = setup();
  const button = root.querySelector('.jp-settings-select');
  const popoutDocument = { settingsWindow: true };
  button.ownerDocument = popoutDocument;
  await button.click();
  assert.equal(Menu.latest.document, popoutDocument);
});

test('About icon links preserve exact destinations, accessible names and safe browser-opening attributes in every language', async () => {
  for (const language of ['zh', 'zh-TW', 'en', 'ja']) {
    const { root, plugin } = setup({ language });
    const before = plain(plugin.settings);
    await tabs(root)[3].click();
    const links = root.querySelectorAll('.jp-settings-about-link');
    assert.deepEqual(links.map(e => e.getAttribute('href')), [
      'https://github.com/houjoe0829/sparkmemo', 'https://x.com/houjoe1',
    ]);
    assert.deepEqual(links.map(e => e.textContent), ['', '']);
    assert.deepEqual(links.map(e => e.getAttribute('aria-label')), [
      `${t('settings.about.github')} · ${t('settings.about.repository')}`,
      `${t('settings.about.x')} · ${t('settings.about.authorX')}`,
    ]);
    assert.deepEqual(links.map(e => e.children[0].icon), ['spark-memo-github', 'spark-memo-x']);
    for (const link of links) {
      assert.equal(link.children.length, 1);
      assert.equal(link.children[0].getAttribute('aria-hidden'), 'true');
      assert.equal(link.getAttribute('title'), undefined);
      const svg = registeredIcons.get(link.children[0].icon);
      assert.match(svg, /<path fill="currentColor" d="M/);
      assert.match(svg, /scale\(4\.1666666667\)/);
      assert.ok(!/<(?:script|image)|https?:|onload=/.test(svg));
    }
    for (const link of links) {
      assert.equal(link.getAttribute('target'), '_blank');
      assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
    }
    assert.deepEqual(plain(plugin.settings), before); assert.equal(plugin.saved.length, 0);
  }
});

test('About brand icon buttons keep equal compact geometry and scoped theme-aware SVG styles', () => {
  const css = assertionCss(path.join(root, 'styles.css'));
  const rule = css.match(/\.jp-settings \.jp-settings-about-btn\s*\{([^}]*)\}/)[1];
  assert.match(rule, /width:\s*38px/); assert.match(rule, /height:\s*38px/);
  assert.match(rule, /display:\s*inline-flex/); assert.match(rule, /align-items:\s*center/);
  assert.match(rule, /justify-content:\s*center/); assert.match(rule, /padding:\s*0/);
  const brandSvg = css.match(/\.jp-settings \.jp-settings-about-icon \.svg-icon\s*\{([^}]*)\}/)[1];
  for (const property of [/width:\s*18px;/, /height:\s*18px;/, /stroke:\s*none/]) assert.match(brandSvg, property);
});

test('all toolbar tabs, tag/location controls and search actions keep accessible names without native hover titles', () => {
  for (const locale of ['zh', 'zh-TW', 'en', 'ja']) {
    setup(); setLanguage(locale);
    const view = Object.create(JournalCaptureView.prototype);
    const root = new Element(); view.buildTabBar(root);
    const buttons = root.querySelectorAll('button');
    assert.equal(buttons.length, 12);
    for (const button of buttons) {
      assert.ok(button.getAttribute('aria-label'), button.textContent);
      assert.equal(button.getAttribute('title'), undefined);
      assert.equal(button.getAttribute('data-tooltip-position'), undefined);
    }
    assert.equal(view.randomMemoBtn, undefined);
    assert.equal(root.querySelector('.jp-search-bar-random-btn'), null);
    assert.equal(view.searchClearBtn.getAttribute('aria-label'), t('search.clearQuery'));
    assert.equal(view.searchClearBtn.icon, 'x');
    assert.ok(view.searchClearBtn.classes.has('is-hidden'));
    view.searchInputEl.value = 'memo'; view.updateSearchActionBtn();
    assert.ok(!view.searchClearBtn.classes.has('is-hidden'));
    assert.equal(view.searchClearBtn.icon, 'x');
    assert.equal(view.searchClearBtn.getAttribute('title'), undefined);
    view.searchInputEl.value = ''; view.updateSearchActionBtn();
    assert.ok(view.searchClearBtn.classes.has('is-hidden'));
  }
});
test('settings and folder pickers suppress hover hints without losing folder selection or localized names', async () => {
  for (const locale of ['zh', 'zh-TW', 'en', 'ja']) {
    const { root, plugin } = setup({ language: locale });
    assert.ok(root.classes.has('jp-no-tooltip'));
    await tabs(root)[1].click();
    const buttons = root.querySelectorAll('button').filter(el => el.classes.has('jp-settings-folder-btn'));
    assert.equal(buttons.length, 2);
    for (const button of buttons) {
      assert.equal(button.getAttribute('aria-label'), t('settings.folderPicker.tooltip'));
      assert.equal(button.getAttribute('title'), undefined); assert.equal(button.component.tooltip, undefined);
    }
    await buttons[0].click();
    assert.ok(FuzzySuggestModal.latest.modalEl.classes.has('jp-no-tooltip'));
    FuzzySuggestModal.latest.onChooseItem('Photos'); await Promise.resolve();
    assert.equal(plugin.settings.imageFolder, 'Photos');
  }
});
test('bare link shortening retains the exact target and accessible address without adding a hover title', () => {
  const view = Object.create(JournalCaptureView.prototype); const bubble = new Element();
  const url = 'https://www.example.com/path?q=memo#section';
  const bare = bubble.createEl('a', { text: url, attr: { href: url } });
  const authored = bubble.createEl('a', { text: 'My link label', attr: { href: url, title: 'User-authored title' } });
  const local = bubble.createEl('a', { text: 'A note', attr: { href: 'obsidian://open?vault=MindCraft' } });
  view.shortenBareLinks(bubble);
  assert.equal(bare.textContent, 'example.com'); assert.ok(bare.classes.has('jp-short-link'));
  assert.equal(bare.getAttribute('href'), url); assert.equal(bare.getAttribute('aria-label'), url);
  assert.equal(bare.getAttribute('title'), undefined);
  assert.equal(authored.getAttribute('title'), 'User-authored title'); assert.equal(authored.textContent, 'My link label');
  assert.equal(local.getAttribute('href'), 'obsidian://open?vault=MindCraft');
});
test('all plugin-owned modal shells including fuzzy pickers opt into the scoped tooltip policy', () => {
  const { ImageMetadataConfirmModal, DeleteConfirmModal, TagRenameModal, TagPickerModal,
    TagDeleteConfirmModal, ImagePreviewModal, FolderSuggestModal } = loaded.exports;
  const moment = require('moment');
  const stub = obsidian.moment;
  try {
    obsidian.moment = moment;
    const modals = [
      new ImageMetadataConfirmModal({}, { capturedAt: null, location: null }, () => {}),
      new DeleteConfirmModal({}, { title: 'Delete memo', audioPaths: [], mode: 'memo', onConfirm() {} }),
      new TagRenameModal({}, 'tag', () => {}), new TagPickerModal({}, ['one', 'two'], 'move', () => {}),
      new TagDeleteConfirmModal({}, { tag: 'tag', hasChildren: false, ownCount: 1, totalCount: 1, onConfirm() {} }),
      new CalendarPickerModal({}, moment('2026-01-01'), async () => new Set(), () => {}),
      new ImagePreviewModal({}, 'blob:preview', 'A photo'),
      new FolderSuggestModal({}, ['/', 'Photos'], () => {}),
    ];
    for (const modal of modals) assert.ok(modal.modalEl.classes.has('jp-no-tooltip'), modal.constructor.name);
  } finally { obsidian.moment = stub; }
});
test('capture shell alone opts into the scoped policy when opened', async () => {
  const view = Object.create(JournalCaptureView.prototype);
  view.containerEl = new Element(); view.containerEl.createDiv(); const root = view.containerEl.createDiv();
  const otherPlugin = new Element();
  view.app = { vault: { on() {} } }; view.registerEvent = () => {};
  view.plugin = { settings: { captureZenMode: false } }; view.zenBtn = new Element('button');
  view.registerDomEvent = () => {};
  for (const name of ['setupCapturePlaceholder', 'buildZenExitButton', 'setupZenBackdrop', 'buildTabBar', 'buildInputCard', 'buildTimeline', 'setupIntersectionObserver', 'setupMobileToolbarAutoHide', 'loadTagIndex']) view[name] = () => {};
  view.fullRebuild = async () => {};
  await view.onOpen();
  assert.ok(root.classes.has('jp-capture-root')); assert.ok(root.classes.has('jp-no-tooltip'));
  assert.ok(!view.containerEl.classes.has('jp-no-tooltip')); assert.ok(!otherPlugin.classes.has('jp-no-tooltip'));
});
test('only Spark Memo ribbon icon receives the scoped suppression marker and keeps its action/name', async () => {
  setup();
  const cleanups = [], icon = new Element();
  const plugin = new SparkMemoPlugin({ vault: { configDir: '.obsidian', adapter: { exists: async () => false } } });
  plugin.manifest = { id: 'spark-memo', dir: '.obsidian/plugins/spark-memo' };
  plugin.register = fn => cleanups.push(fn);
  plugin.loadSettings = async () => {}; plugin.applyCSSVariables = () => {};
  plugin.registerEditorExtension = () => {}; plugin.createEditorExtensions = () => [];
  plugin.registerMarkdownPostProcessor = () => {}; plugin.addSettingTab = () => {};
  plugin.registerView = () => {}; plugin.addCommand = () => {};
  let clicked = false; plugin.activateCaptureView = () => { clicked = true; };
  plugin.addRibbonIcon = (name, label, action) => { icon.setAttribute('aria-label', label); icon.action = action; return icon; };
  try {
    await plugin.onload();
    assert.ok(icon.classes.has('jp-no-tooltip')); assert.equal(icon.getAttribute('aria-label'), 'Spark Memo');
    icon.action(); assert.ok(clicked);
  } finally { cleanups.forEach(fn => fn()); }
});

test('About includes one approved paragraph without a list between version and link buttons', async () => {
  const expected = {"zh": "Spark Memo 是一款 Obsidian 日记插件，支持用文字、照片和录音快速记录日常，按照片的拍摄时间与地点补记，并通过年度热力图和离线世界地图回顾记录。", "en": "Spark Memo is an Obsidian journaling plugin for capturing everyday moments with text, photos, and audio. Use a photo’s original time and location to record past moments, and revisit your entries through yearly heatmaps and an offline world map.", "zh-TW": "Spark Memo 是一款 Obsidian 日記外掛，支援用文字、照片和錄音快速記錄日常，按照片的拍攝時間與地點補記，並透過年度熱力圖和離線世界地圖回顧記錄。", "ja": "Spark Memo は、テキスト・写真・音声で日々の出来事をすばやく記録できる Obsidian の日記プラグインです。写真の撮影日時と場所を使って過去の出来事を記録し、年間ヒートマップやオフラインの世界地図で振り返ることができます。"};
  for (const language of ['zh', 'zh-TW', 'en', 'ja']) {
    const { root, plugin } = setup({ language });
    await tabs(root)[3].click();
    const about = root.querySelector('.jp-settings-about');
    const description = root.querySelector('.jp-settings-about-description');
    assert.equal(about.children[2], description);
    assert.equal(about.children[3], root.querySelector('.jp-settings-about-actions'));
    assert.deepEqual(description.children.map(e => e.tagName), ['p']);
    assert.equal(description.children[0].textContent, t('settings.about.intro'));
    assert.equal(description.children[0].textContent, expected[language]);
    assert.equal(description.querySelectorAll('ol').length, 0);
    assert.equal(description.querySelectorAll('li').length, 0);
    assert.equal(plugin.saved.length, 0);
    assert.equal(root.querySelectorAll('.jp-settings-about-btn').length, 3);
  }
});

test('rewind headings use history for chronological On this day and dice for single Random Memo without extra actions', async () => {
  const moment = require('moment');
  const stub = obsidian.moment;
  obsidian.moment = moment;
  try {
    for (const locale of ['zh', 'zh-TW', 'en', 'ja']) {
      setup(); setLanguage(locale);
      const view = Object.create(JournalCaptureView.prototype);
      view.searchClearBtn = new Element('button'); view.searchClearBtn.icon = 'x';
      view.searchClearBtn.setAttr('aria-label', t('search.clearQuery'));
      view.searchInputEl = { value: '' }; view.updateSearchActionBtn();
      view.renderEntryBody = async (text, bubble) => { bubble.setText(text); };
      for (const method of ['applyImageGrid', 'attachImagePreviews', 'renderFileEmbedCards', 'attachTagClickHandlers', 'registerEntryMenu', 'markObservedToday']) view[method] = () => {};
      const actions = []; view.currentTab = 'search'; view.switchTab = tab => actions.push(tab);

      const entries = [
        { timestamp: '21:10', text: 'Evening note', lineIndex: 3 },
        { timestamp: '08:30', text: 'Morning note', lineIndex: 1 },
        { timestamp: '08:30', text: 'Second morning note', lineIndex: 2 },
      ];
      // On this day: 1 year ago uses dedicated label; 2+ years ago includes year count
      const oneYearAgo = moment().startOf('day').subtract(1, 'years');
      const expectedHeader = view.formatDateHeader(oneYearAgo, entries.length);
      const otdDay = { date: oneYearAgo, el: new Element(), filePath: `daily/${oneYearAgo.format('YYYY-MM-DD')}.md`, scope: { register() {} }, reviewKind: 'on-this-day' };
      view.renderOnThisDayContent(otdDay, entries); await Promise.resolve();
      const otdMarker = otdDay.el.children[0].children[0];
      assert.ok(otdMarker.classes.has('jp-timeline-dot--header')); assert.ok(otdMarker.classes.has('jp-timeline-dot--anniversary'));
      assert.equal(otdMarker.icon, 'history');
      assert.equal(otdMarker.tagName, 'div'); assert.equal(otdMarker.getAttribute('aria-hidden'), 'true');
      assert.equal(otdMarker.getAttribute('title'), undefined); assert.equal(otdMarker.listeners.click, undefined);
      assert.equal(otdDay.el.querySelector('.jp-timeline-header-title').textContent, t('search.onThisDayLastYear'));
      assert.equal(otdDay.el.querySelector('.jp-timeline-header-sub').textContent, `${expectedHeader.title} · ${expectedHeader.subtitle}`);
      assert.deepEqual(otdDay.el.querySelectorAll('.jp-timeline-bubble').map(el => el.textContent), ['Morning note', 'Second morning note', 'Evening note']);
      const otdOrdinaryDot = otdDay.el.children[1].children[0];
      assert.ok(otdOrdinaryDot.classes.has('jp-timeline-dot')); assert.ok(!otdOrdinaryDot.classes.has('jp-timeline-dot--anniversary'));
      assert.equal(otdOrdinaryDot.icon, undefined);
      const otdButtons = otdDay.el.querySelectorAll('button'); assert.equal(otdButtons.length, 1);
      assert.equal(otdButtons[0].icon, 'crosshair'); await otdButtons[0].click();
      assert.equal(view.currentDate.format('YYYY-MM-DD'), oneYearAgo.format('YYYY-MM-DD'));

      const twoYearsAgo = moment().startOf('day').subtract(2, 'years');
      const otdOlderDay = { date: twoYearsAgo, el: new Element(), filePath: `daily/${twoYearsAgo.format('YYYY-MM-DD')}.md`, scope: { register() {} }, reviewKind: 'on-this-day' };
      view.renderOnThisDayContent(otdOlderDay, entries); await Promise.resolve();
      assert.equal(otdOlderDay.el.querySelector('.jp-timeline-header-title').textContent, t('search.onThisDayYearsAgo', { years: '2' }));

      // Random Memo: single entry, no subtitle, timestamp includes date
      const randomDay = { date: moment('2024-12-09'), el: new Element(), filePath: 'daily/2024-12-09.md', scope: { register() {} }, reviewKind: 'random-memo' };
      view.renderRandomMemoContent(randomDay, { timestamp: '14:46', text: 'Memo text', lineIndex: 1 }); await Promise.resolve();
      const randMarker = randomDay.el.children[0].children[0];
      assert.ok(randMarker.classes.has('jp-timeline-dot--header')); assert.ok(randMarker.classes.has('jp-timeline-dot--random'));
      assert.equal(randMarker.icon, 'dice');
      assert.equal(randMarker.tagName, 'div'); assert.equal(randMarker.getAttribute('aria-hidden'), 'true');
      assert.equal(randMarker.getAttribute('title'), undefined); assert.equal(randMarker.listeners.click, undefined);
      assert.equal(randomDay.el.querySelector('.jp-timeline-header-title').textContent, t('search.randomMemoLabel'));
      assert.equal(randomDay.el.querySelector('.jp-timeline-header-sub'), null);
      assert.equal(randomDay.el.querySelector('.jp-timestamp').textContent, '2024/12/9 14:46');
      assert.deepEqual(randomDay.el.querySelectorAll('.jp-timeline-bubble').map(el => el.textContent), ['Memo text']);
      const randButtons = randomDay.el.querySelectorAll('button'); assert.equal(randButtons.length, 1);
      assert.equal(randButtons[0].icon, 'crosshair'); await randButtons[0].click();
      assert.equal(view.currentDate.format('YYYY-MM-DD'), '2024-12-09');

      assert.deepEqual(actions, ['capture', 'capture']);
      view.searchInputEl.value = 'find'; view.updateSearchActionBtn();
      assert.ok(!view.searchClearBtn.classes.has('is-hidden'));
      assert.equal(view.searchClearBtn.icon, 'x');
      assert.equal(view.searchClearBtn.getAttribute('aria-label'), t('search.clearQuery'));
    }
  } finally {
    obsidian.moment = stub;
  }
});
test('rewind heading icons keep the existing header anchor with mobile-safe 14px SVG sizing', () => {
  const css = assertionCss(path.join(root, 'styles.css'));
  const rule = selector => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const found = css.match(new RegExp('(?:^|\\n)' + escaped + '\\s*\\{([^}]+)\\}'));
    assert.ok(found, selector); return found[1];
  };
  for (const cls of ['.jp-timeline-dot--random', '.jp-timeline-dot--anniversary']) {
    const marker = rule(cls);
    assert.match(marker, /color:\s*var\(--jp-tl-dot\)/);
    assert.match(marker, /border:\s*0\s*;/); assert.match(marker, /box-shadow:\s*none\s*;/);
    assert.ok(!/\b(?:left|top|width|height):/.test(marker)); // Inherit the unchanged header-dot anchor.
    const svg = rule(`${cls} svg`);
    assert.match(svg, /(?:^|\n)\s*width:\s*14px\s*;/);
    assert.match(svg, /(?:^|\n)\s*height:\s*14px\s*;/);
    assert.match(svg, /flex:\s*0 0 auto\s*;/);
  }
});

test('search bar omits random button and overrides host input/button chrome cleanly', () => {
  setup();
  const view = Object.create(JournalCaptureView.prototype);
  const rootEl = new Element();
  view.buildTabBar(rootEl);
  const searchBar = rootEl.querySelector('.jp-search-bar');
  assert.ok(searchBar);
  assert.equal(searchBar.querySelector('.jp-search-bar-random-btn'), null);

  const rawCss = require('node:fs').readFileSync(path.join(root, 'styles.css'), 'utf8');
  assert.ok(!rawCss.includes('.jp-search-bar-random-btn'));
  const barRule = rawCss.match(/(?:^|\n)\.jp-search-bar\s*\{([^}]+)\}/);
  assert.ok(barRule);
  for (const decl of ['flex: 0 0 auto;', 'height: 38px;', 'min-height: 38px;']) {
    assert.ok(barRule[1].includes(decl), decl);
  }
  const mobileBarRule = rawCss.match(/\.is-mobile\s+\.jp-search-bar\s*\{([^}]+)\}/);
  assert.ok(mobileBarRule);
  for (const decl of ['height: 42px;', 'min-height: 42px;']) {
    assert.ok(mobileBarRule[1].includes(decl), decl);
  }
  const inputRule = rawCss.match(/input\.jp-search-input\.jp-search-input\.jp-search-input\s*\{([^}]+)\}/);
  assert.ok(inputRule);
  for (const decl of ['background: transparent;', 'padding: 0;', 'border: none;', 'border-radius: 0;', 'height: auto;', 'box-shadow: none;', '-webkit-appearance: none;']) {
    assert.ok(inputRule[1].includes(decl), decl);
  }
  for (const state of [':hover', ':focus', ':focus-visible', ':active']) {
    assert.ok(rawCss.includes(`input.jp-search-input.jp-search-input.jp-search-input${state}`), state);
  }
  const clearRule = rawCss.match(/button\.jp-search-bar-clear-btn\.jp-search-bar-clear-btn\.jp-search-bar-clear-btn\s*\{([^}]+)\}/);
  assert.ok(clearRule);
  for (const decl of ['background: transparent;', 'border: none;', 'box-shadow: none;', 'border-radius: 50%;']) {
    assert.ok(clearRule[1].includes(decl), decl);
  }
});

test('language setting uses only the approved one-sentence scope description', () => {
  for (const [language, label, description] of [
    ['zh', '语言', '设置 Spark Memo 的界面和新获取地名的语言。'],
    ['en', 'Language', 'Sets the language for Spark Memo’s interface and newly retrieved place names.'],
  ]) {
    const { root, plugin } = setup({ language });
    const setting = row(root, label);
    assert.equal(setting.desc, description);
    assert.equal(plugin.saved.length, 0);
  }
});

test('plugin startup initializes the geocoder without querying locations or writing notes/settings', async () => {
  setup();
  const reads = [], writes = [], cleanups = [], registrations = [];
  const previousRequest = obsidian.requestUrl;
  let requests = 0;
  obsidian.requestUrl = async () => { requests++; throw Error('Startup must not query locations'); };
  try {
    const plugin = new SparkMemoPlugin({ vault: { configDir: '.custom', adapter: {
      exists: async path => { reads.push(path); return false; },
      read: async () => { throw Error('No cache exists'); },
      write: async (...args) => { writes.push(args); },
    } } });
    plugin.manifest = { id: 'spark-memo', name: 'Spark Memo', dir: '.custom/plugins/spark-memo' };
    plugin.loadData = async () => ({ language: 'en' });
    plugin.saveData = async () => { throw Error('Startup must not save settings'); };
    plugin.register = fn => cleanups.push(fn);
    plugin.registerEditorExtension = () => {};
    plugin.registerMarkdownPostProcessor = () => {};
    plugin.addSettingTab = () => registrations.push('settings');
    plugin.registerView = () => registrations.push('capture');
    plugin.addCommand = () => {};
    plugin.addRibbonIcon = () => new Element('button');
    await plugin.onload();
    await Promise.resolve();
    assert.deepEqual(reads, ['.custom/plugins/spark-memo/geocode-cache.json']);
    assert.equal(cleanups.length, 1);
    assert.equal(requests, 0); assert.equal(writes.length, 0);
    assert.deepEqual(registrations, ['settings', 'capture']);
    cleanups.forEach(fn => fn());
  } finally { obsidian.requestUrl = previousRequest; }
});


// Real composer construction and shared write path under DOM doubles.
// These establish behavior, not actual Obsidian keyboard dispatch or visual acceptance.
function composer({ mac = true, mobile = false, ios = false, language = 'en' } = {}) {
  setup(); setLanguage(language);
  Object.assign(obsidian.Platform, { isMacOS: mac, isMobile: mobile, isIosApp: ios });
  const previousMoment = obsidian.moment; obsidian.moment = require('moment');
  const view = new JournalCaptureView({}, { settings: { ...DEFAULT_SETTINGS } });
  obsidian.moment = previousMoment;
  view.app = { scope: { sentinel: 'host-scope' }, metadataCache: { on() {} }, vault: { on() {} } };
  view.registerEvent = () => {}; view.registerDomEvent = () => {};
  for (const name of ['renderCaptureTimePill', 'renderLocationPill', 'renderMetadataHintPill', 'renderEditingPill', 'renderFollowUpPill', 'renderAttachmentList', 'autoResizeTextarea']) view[name] = () => {};
  const root = new Element();
  view.containerEl = new Element(); view.containerEl.createDiv(); view.containerEl.children.push(root);
  view.buildInputCard(root);
  return { view, root };
}
function keyEvent(view, overrides = {}) {
  return {
    target: view.textareaEl, key: 'Enter', metaKey: obsidian.Platform.isMacOS || obsidian.Platform.isIosApp,
    ctrlKey: !(obsidian.Platform.isMacOS || obsidian.Platform.isIosApp), shiftKey: false, altKey: false,
    repeat: false, isComposing: false, keyCode: 13, timeStamp: performance.now(), defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; },
    ...overrides,
  };
}
function textareaKey(view, overrides) {
  const event = keyEvent(view, overrides);
  view.textareaEl.listeners.keydown.forEach(fn => fn(event));
  return event;
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }
function readyToWrite(view) {
  const moment = require('moment'); obsidian.moment = moment;
  view.textareaEl.value = 'A memo'; view.days = [{ date: moment() }];
  view.fullRebuild = async () => {};
  view.refreshSubmitState();
}
test('composer keycaps follow OS rather than language, hide on mobile, and preserve localized accessibility', () => {
  for (const language of ['zh', 'zh-TW', 'en', 'ja']) {
    for (const mac of [true, false]) {
      const { view, root } = composer({ mac, language });
      const hint = root.querySelector('kbd');
      assert.equal(hint.textContent, mac ? '⌘ ↵' : 'Ctrl ↵');
      assert.equal(hint.getAttribute('aria-hidden'), 'true'); assert.equal(hint.getAttribute('title'), undefined);
      assert.equal(hint.listeners.click, undefined);
      assert.equal(view.submitBtn.getAttribute('aria-label'), t('capture.submit'));
      assert.equal(view.submitBtn.getAttribute('aria-keyshortcuts'), mac ? 'Meta+Enter' : 'Control+Enter');
      const group = root.querySelector('.jp-capture-submit-group');
      assert.equal(group.children[0], hint); assert.equal(group.children[1], view.submitBtn);
      assert.equal(view.submitBtn.icon, 'arrow-up'); assert.equal(view.submitBtn.disabled, true);
    }
  }
  for (const ios of [true, false]) {
    const { root, view } = composer({ mac: false, mobile: true, ios });
    assert.equal(root.querySelector('kbd'), null);
    assert.equal(view.submitBtn.getAttribute('aria-keyshortcuts'), ios ? 'Meta+Enter' : 'Control+Enter');
  }
});
test('exact platform chord saves only in composer, including scoped host interception and textarea fallback', () => {
  for (const mac of [true, false]) {
    const { view } = composer({ mac }); let saves = 0;
    view.handleSubmit = async () => { saves++; };
    const [binding] = view.scope.bindings;
    assert.equal(view.scope.parent, view.app.scope); assert.deepEqual(plain(binding.modifiers), ['Mod']); assert.equal(binding.key, 'Enter');
    const event = keyEvent(view);
    assert.equal(binding.callback(event), false); assert.equal(saves, 1);
    assert.ok(event.defaultPrevented); assert.ok(event.stopped);
    // If a host still dispatches the consumed event, the fallback cannot save twice.
    view.textareaEl.listeners.keydown.forEach(fn => fn(event)); assert.equal(saves, 1);
    textareaKey(view); assert.equal(saves, 2);
    for (const overrides of [
      { target: new Element('textarea') }, { key: 's' }, { metaKey: false, ctrlKey: false },
      { metaKey: !mac, ctrlKey: mac }, { shiftKey: true }, { altKey: true }, { metaKey: true, ctrlKey: true },
    ]) assert.equal(binding.callback(keyEvent(view, overrides)), undefined);
    assert.equal(saves, 2);
    view.currentTab = 'search'; assert.equal(binding.callback(keyEvent(view)), undefined); assert.equal(saves, 2);
  }
});
test('ordinary Enter keeps newline or suggestion confirmation; save chord never selects a suggestion', () => {
  const { view } = composer(); let saves = 0, tag = 0, mention = 0;
  view.handleSubmit = async () => { saves++; };
  assert.equal(textareaKey(view, { metaKey: false }).defaultPrevented, false); assert.equal(saves, 0);
  view.selectTagSuggestion = () => { tag++; };
  view.selectMentionSuggestion = () => { mention++; };
  view.tagSuggestRange = { start: 0, end: 2 }; view.tagSuggestMatches = ['#tag'];
  textareaKey(view); assert.equal(saves, 1); assert.equal(tag, 0);
  textareaKey(view, { metaKey: false }); textareaKey(view, { metaKey: false, key: 'Tab' }); assert.equal(tag, 2);
  view.mentionSuggestRange = { start: 0, end: 2 }; view.mentionSuggestMatches = [{}];
  textareaKey(view); assert.equal(saves, 2); assert.equal(mention, 0);
  textareaKey(view, { metaKey: false }); textareaKey(view, { metaKey: false, key: 'Tab' }); assert.equal(mention, 2);
});
test('composition and long-press never submit or accidentally select a suggestion', () => {
  const { view } = composer(); let saves = 0, selected = 0;
  view.handleSubmit = async () => { saves++; };
  view.mentionSuggestRange = { start: 0, end: 2 }; view.mentionSuggestMatches = [{}];
  view.selectMentionSuggestion = () => { selected++; };
  for (const override of [{ isComposing: true }, { key: 'Process' }, { key: 'Unidentified' }]) {
    assert.equal(view.scope.bindings[0].callback(keyEvent(view, override)), undefined);
    textareaKey(view, override); textareaKey(view, { ...override, metaKey: false });
  }
  view.textareaEl.listeners.compositionstart[0]();
  textareaKey(view); textareaKey(view, { metaKey: false }); assert.equal(saves, 0); assert.equal(selected, 0);
  view.textareaEl.listeners.compositionend[0]({ timeStamp: performance.now() });
  view.textareaEl.listeners.keyup.forEach(fn => fn(keyEvent(view)));
  assert.ok(textareaKey(view, { repeat: true }).defaultPrevented); assert.equal(saves, 0);
  textareaKey(view); assert.equal(saves, 1); assert.equal(selected, 0);
});
test('composition boundary order never saves, selects suggestions or exits Zen, without reading keyCode', async () => {
  for (const endedFirst of [false, true]) {
    for (const key of ['Enter', 'Escape']) {
      const { view } = composer(); let saves = 0, selections = 0;
      view.handleSubmit = async () => saves++;
      view.selectMentionSuggestion = () => selections++;
      view.mentionSuggestRange = { start: 0, end: 2 }; view.mentionSuggestMatches = [{}];
      view.zenMode = true;
      view.textareaEl.listeners.compositionstart[0]();
      if (endedFirst) view.textareaEl.listeners.compositionend[0]({ timeStamp: 100 });
      const event = keyEvent(view, { key, timeStamp: 101, isComposing: !endedFirst });
      Object.defineProperty(event, 'keyCode', { get() { throw Error('Deprecated keyCode must not be read'); } });
      for (const binding of view.scope.bindings.filter(binding => binding.key === key)) binding.callback(event);
      view.textareaEl.listeners.keydown.forEach(fn => fn(event));
      assert.equal(saves, 0); assert.equal(selections, 0); assert.equal(view.zenMode, true);
      assert.equal(event.defaultPrevented, false);
      if (!endedFirst) view.textareaEl.listeners.compositionend[0]({ timeStamp: 102 });
      view.textareaEl.listeners.keyup.forEach(fn => fn(keyEvent(view, { key, timeStamp: 103 })));
      assert.equal(view.isInputMethodEvent(keyEvent(view, { key, timeStamp: 104 })), false);
    }
  }
});
test('composition end guard expires without keyup and never blocks the mouse submit path', async () => {
  const { view } = composer();
  view.textareaEl.listeners.compositionend[0]({ timeStamp: 100 });
  assert.equal(view.isInputMethodEvent(keyEvent(view, { timeStamp: 101 })), true);
  assert.equal(view.isInputMethodEvent(keyEvent(view, { key: 'Escape', timeStamp: 599 })), true);
  assert.equal(view.isInputMethodEvent(keyEvent(view, { timeStamp: 600 })), false);
  assert.equal(view.isInputMethodEvent(keyEvent(view, { key: 'a', timeStamp: 101 })), false);
  view.textareaEl.value = 'A draft'; let writes = 0;
  view.plugin.writeJournalEntry = async () => { writes++; return false; };
  await view.handleSubmit(); assert.equal(writes, 1);
});
test('shared submit rejects empty, recording and composition states without writes', async () => {
  const { view } = composer(); let writes = 0;
  view.plugin.writeJournalEntry = async () => { writes++; return false; };
  await view.handleSubmit(); textareaKey(view); await settle(); assert.equal(writes, 0);
  view.textareaEl.value = 'A draft'; view.recordingBusy = true; view.refreshSubmitState();
  assert.equal(view.submitBtn.disabled, true); textareaKey(view); await view.handleSubmit(); assert.equal(writes, 0);
  view.recordingBusy = false; view.inputComposing = true; await view.handleSubmit(); assert.equal(writes, 0);
  view.inputComposing = false; view.refreshSubmitState(); assert.equal(view.submitBtn.disabled, false);
});
test('keyboard and click share a single write lock, even when input refreshes during saving', async () => {
  const { view } = composer(); const previousMoment = obsidian.moment;
  try {
    readyToWrite(view); const write = deferred(); let calls = 0;
    view.plugin.writeJournalEntry = async () => { calls++; return write.promise; };
    textareaKey(view); assert.equal(calls, 1); assert.equal(view.isSubmitting, true);
    assert.equal(view.submitBtn.disabled, true); assert.equal(view.submitBtn.icon, 'loader-2');
    view.refreshSubmitState(); assert.equal(view.submitBtn.disabled, true);
    textareaKey(view); await view.submitBtn.click(); await view.handleSubmit(); assert.equal(calls, 1);
    write.resolve(true); await settle();
    assert.equal(view.isSubmitting, false); assert.equal(view.textareaEl.value, '');
    assert.equal(view.submitBtn.disabled, true); assert.equal(view.submitBtn.icon, 'arrow-up');
  } finally { obsidian.moment = previousMoment; }
});
test('failed writes release the lock and keep the draft available for retry', async () => {
  for (const throws of [false, true]) {
    const { view } = composer(); const previousMoment = obsidian.moment;
    try {
      readyToWrite(view); let calls = 0;
      view.plugin.writeJournalEntry = async () => { calls++; if (throws) throw Error('Expected test failure'); return false; };
      await view.handleSubmit();
      assert.equal(calls, 1); assert.equal(view.textareaEl.value, 'A memo');
      assert.equal(view.isSubmitting, false); assert.equal(view.submitBtn.disabled, false); assert.equal(view.submitBtn.icon, 'arrow-up');
      await view.handleSubmit(); assert.equal(calls, 2);
    } finally { obsidian.moment = previousMoment; }
  }
});
test('shortcut reuses editing and attachment-only save paths without appending duplicate new memos', async () => {
  const { view } = composer(); const previousMoment = obsidian.moment;
  try {
    readyToWrite(view); view.editingEntry = { sentinel: 'existing memo' };
    let appended = 0, edited = 0;
    view.plugin.writeJournalEntry = async () => { appended++; return false; };
    view.updateEditedEntry = async (raw, editing) => {
      edited++; assert.equal(raw, 'A memo'); assert.equal(editing, view.editingEntry); return true;
    };
    textareaKey(view); await settle(); assert.equal(edited, 1); assert.equal(appended, 0); assert.equal(view.editingEntry, null);
    for (const kind of ['pendingImages', 'pendingAudio', 'pendingFiles']) {
      const file = { path: 'Attachments/item' };
      view[kind] = kind === 'pendingAudio' ? [{ file, duration: '00:01' }] : [file];
      view.textareaEl.value = ''; view.refreshSubmitState(); assert.equal(view.submitBtn.disabled, false);
      textareaKey(view); await settle(); assert.equal(appended, 1);
      appended = 0; view[kind] = [];
    }
  } finally { obsidian.moment = previousMoment; }
});
test('microphone permission and recording finalization block saving until the audio attachment is ready', async () => {
  const { view } = composer(); view.textareaEl.value = 'Recording draft';
  const previous = runtimeNavigator.mediaDevices.getUserMedia;
  try {
    const permission = deferred(); runtimeNavigator.mediaDevices.getUserMedia = () => permission.promise;
    const starting = view.startRecordingFn(); assert.equal(view.recordingBusy, true); assert.equal(view.submitBtn.disabled, true);
    let writes = 0; view.plugin.writeJournalEntry = async () => { writes++; return false; };
    textareaKey(view); await settle(); assert.equal(writes, 0);
    permission.resolve({ getTracks: () => [] }); await starting;
    assert.equal(view.recordingBusy, true);
    const audio = deferred(); view.saveAudioToVault = () => audio.promise;
    view.addPendingAudio = file => view.pendingAudio.push({ file, duration: '00:01' });
    const stopping = TestMediaRecorder.latest.onstop();
    textareaKey(view); await settle(); assert.equal(writes, 0); assert.equal(view.recordingBusy, true);
    audio.resolve({ path: 'Audio/recording.webm' }); await stopping;
    assert.equal(view.recordingBusy, false); assert.equal(view.pendingAudio.length, 1); assert.equal(view.submitBtn.disabled, false);
  } finally { runtimeNavigator.mediaDevices.getUserMedia = previous; }
});
// Recording lifecycle uses simulated devices only; never request the real microphone.
async function withRecordingDevices(run) {
  const previousMic = runtimeNavigator.mediaDevices.getUserMedia;
  const previousNow = runtimePerformance.now;
  const previousWindow = {};
  const effects = { stoppedTracks: 0, closedContexts: 0, disconnectedProcessors: 0,
    timers: new Map(), intervals: new Map(), frames: new Set(), now: 100000 };
  const stream = { getTracks: () => [{ stop() { effects.stoppedTracks++; } }] };
  let nextId = 1;
  const overrides = {
    AudioContext: class {
      constructor() { this.sampleRate = 48000; this.state = 'running'; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createAnalyser() { return {}; }
      close() { this.state = 'closed'; effects.closedContexts++; return Promise.resolve(); }
    },
    AudioWorkletNode: class {
      constructor() { this.port = { onmessage: null, close() {} }; }
      connect() {}
      disconnect() { effects.disconnectedProcessors++; }
    },
    requestAnimationFrame() { const id = nextId++; effects.frames.add(id); return id; },
    cancelAnimationFrame(id) { effects.frames.delete(id); },
    setTimeout(fn, delay) { const id = nextId++; effects.timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { effects.timers.delete(id); },
    setInterval(fn, delay) { const id = nextId++; effects.intervals.set(id, { fn, delay }); return id; },
    clearInterval(id) { effects.intervals.delete(id); },
  };
  for (const key of Object.keys(overrides)) previousWindow[key] = runtimeWindow[key];
  Object.assign(runtimeWindow, overrides);
  runtimePerformance.now = () => effects.now;
  runtimeNavigator.mediaDevices.getUserMedia = async () => stream;
  try { await run({ stream, effects }); }
  finally {
    runtimeNavigator.mediaDevices.getUserMedia = previousMic;
    runtimePerformance.now = previousNow;
    Object.assign(runtimeWindow, previousWindow);
  }
}

test('closing a recording releases devices and saves the final audio without creating a memo', async () => {
  await withRecordingDevices(async ({ effects }) => {
    const { view } = composer();
    view.teardownMap = () => {}; // The composer harness does not build other panes/toolbars.
    view.teardownMobileToolbarAutoHide = () => {};
    view.plugin.settings.sttEndpoint = 'https://example.invalid/transcribe';
    view.plugin.settings.sttApiKey = 'test-key';
    const saved = [];
    view.saveAudioToVault = async blob => { saved.push(blob); return { path: 'Audio/closed.webm' }; };
    let memoWrites = 0, transcriptions = 0, attachments = 0;
    view.plugin.writeJournalEntry = async () => { memoWrites++; return true; };
    view.transcribeAudio = async () => { transcriptions++; return 'Transcript'; };
    view.addPendingAudio = () => { attachments++; };
    const staleStart = view.startRecordingFn;
    await staleStart();
    const recorder = TestMediaRecorder.latest;
    assert.equal(recorder.state, 'recording');
    assert.equal(effects.frames.size, 1);
    assert.equal(effects.timers.size, 1);
    await view.onClose();
    assert.equal(recorder.state, 'inactive');
    assert.equal(effects.stoppedTracks, 1);
    assert.equal(effects.closedContexts, 1);
    assert.equal(effects.disconnectedProcessors, 1);
    assert.equal(effects.frames.size, 0);
    assert.equal(effects.timers.size, 0);
    assert.equal(effects.intervals.size, 0);
    await recorder.stopping;
    assert.equal(saved.length, 1);
    assert.equal(await saved[0].text(), 'recorded audio');
    assert.equal(memoWrites, 0);
    assert.equal(transcriptions, 0);
    assert.equal(attachments, 0);
    assert.equal(view.recordingBusy, false);
    assert.equal(view.startRecordingFn, null);
    await staleStart();
    await view.onClose();
    assert.equal(TestMediaRecorder.latest, recorder);
    assert.equal(effects.stoppedTracks, 1);
    assert.equal(effects.closedContexts, 1);
    assert.equal(saved.length, 1);
  });
});

test('microphone permission arriving after close releases its stream without starting a recorder', async () => {
  await withRecordingDevices(async ({ stream, effects }) => {
    const { view } = composer();
    view.teardownMap = () => {}; // The composer harness does not build other panes/toolbars.
    view.teardownMobileToolbarAutoHide = () => {};
    const permission = deferred();
    runtimeNavigator.mediaDevices.getUserMedia = () => permission.promise;
    const previousRecorder = TestMediaRecorder.latest;
    const starting = view.startRecordingFn();
    await view.onClose();
    permission.resolve(stream);
    await starting;
    assert.equal(effects.stoppedTracks, 1);
    assert.equal(TestMediaRecorder.latest, previousRecorder);
    assert.equal(effects.frames.size, 0);
    assert.equal(effects.timers.size, 0);
    assert.equal(effects.intervals.size, 0);
    assert.equal(view.recordingBusy, false);
    assert.equal(view.startRecordingFn, null);
  });
});

test('closing while audio is being saved preserves the file and avoids updating a reopened view', async () => {
  await withRecordingDevices(async ({ effects }) => {
    const { view } = composer();
    view.teardownMap = () => {}; // The composer harness does not build other panes/toolbars.
    view.teardownMobileToolbarAutoHide = () => {};
    const audio = deferred();
    let saves = 0;
    view.saveAudioToVault = () => { saves++; return audio.promise; };
    let attachments = 0;
    view.addPendingAudio = () => { attachments++; };
    await view.startRecordingFn();
    const recorder = TestMediaRecorder.latest;
    await view.inputCardEl.querySelector('.jp-recording-stop').click();
    await settle();
    assert.equal(saves, 1);
    await view.onClose();
    // A new composer can become busy before the old save completes.
    view.buildInputCard(view.containerEl.children[1]);
    view.recordingBusy = true;
    audio.resolve({ path: 'Audio/closed.webm' });
    await recorder.stopping;
    assert.equal(saves, 1);
    assert.equal(attachments, 0);
    assert.equal(view.recordingBusy, true);
    assert.equal(effects.stoppedTracks, 1);
    assert.equal(effects.closedContexts, 1);
  });
});

test('a save failure after closing stays visible and leaves recording resources released', async () => {
  await withRecordingDevices(async ({ effects }) => {
    const { view } = composer();
    view.teardownMap = () => {};
    view.teardownMobileToolbarAutoHide = () => {};
    const before = notices.length;
    view.saveAudioToVault = async () => { throw Error('closed recording save failed'); };
    await view.startRecordingFn();
    const recorder = TestMediaRecorder.latest;
    await view.onClose();
    await recorder.stopping;
    assert.equal(effects.stoppedTracks, 1);
    assert.equal(effects.closedContexts, 1);
    assert.equal(effects.timers.size, 0);
    assert.equal(effects.intervals.size, 0);
    assert.equal(effects.frames.size, 0);
    assert.equal(notices.length, before + 1);
    assert.ok(notices.at(-1).includes('closed recording save failed'));
    assert.equal(view.recordingBusy, false);
  });
});

for (const failure of ['constructor', 'start']) {
  test(`recorder ${failure} failure releases the microphone, keeps the error and allows retry`, async () => {
    await withRecordingDevices(async ({ effects }) => {
      const { view } = composer();
      view.teardownMap = () => {};
      view.teardownMobileToolbarAutoHide = () => {};
      view.textareaEl.value = 'Keep this draft';
      view.saveAudioToVault = async () => ({ path: 'Audio/retry.webm' });
      const message = `Simulated recorder ${failure} failure`;
      const previousStart = TestMediaRecorder.prototype.start;
      const previousError = TestMediaRecorder.constructorError;
      try {
        if (failure === 'constructor') TestMediaRecorder.constructorError = Error(message);
        else TestMediaRecorder.prototype.start = () => { throw Error(message); };
        await view.startRecordingFn();
        assert.equal(effects.stoppedTracks, 1);
        assert.equal(view.recordingBusy, false);
        assert.equal(view.submitBtn.disabled, false);
        assert.equal(view.textareaEl.value, 'Keep this draft');
        assert.ok(notices.at(-1).includes(message));
        assert.equal(effects.timers.size, 0);
        assert.equal(effects.intervals.size, 0);
      } finally {
        TestMediaRecorder.prototype.start = previousStart;
        TestMediaRecorder.constructorError = previousError;
      }
      await view.startRecordingFn();
      assert.equal(TestMediaRecorder.latest.state, 'recording');
      await view.onClose();
      await TestMediaRecorder.latest.stopping;
      assert.equal(effects.stoppedTracks, 2);
      assert.equal(effects.intervals.size, 0);
    });
  });
}

for (const waveform of ['working', 'context-failure', 'analyser-failure']) {
  test(`recording controls, clock and saved audio remain usable with ${waveform}`, async () => {
    await withRecordingDevices(async ({ effects }) => {
      const Context = runtimeWindow.AudioContext;
      if (waveform === 'context-failure') {
        runtimeWindow.AudioContext = class { constructor() { throw Error('Simulated AudioContext failure'); } };
      } else if (waveform === 'analyser-failure') {
        runtimeWindow.AudioContext = class extends Context { createAnalyser() { throw Error('Simulated analyser failure'); } };
      }
      const { view, root } = composer();
      const saved = [], attachments = [];
      let memoWrites = 0;
      view.saveAudioToVault = async blob => { saved.push(blob); return { path: 'Audio/waveform.webm' }; };
      view.addPendingAudio = (file, duration) => { attachments.push({ file, duration }); };
      view.plugin.writeJournalEntry = async () => { memoWrites++; return true; };
      await view.startRecordingFn();
      const recorder = TestMediaRecorder.latest;
      assert.equal(recorder.state, 'recording');
      assert.equal(root.querySelector('.jp-recording-bar').hidden, false);
      assert.ok(root.querySelector('.jp-recording-stop'));
      assert.equal(root.querySelector('.jp-recording-status').textContent, t('capture.recording'));
      assert.equal(root.querySelector('.jp-recording-time').textContent, '00:00');
      assert.equal(effects.intervals.size, 1);
      const clock = [...effects.intervals.values()][0];
      assert.equal(clock.delay, 1000);
      effects.now += 65000;
      clock.fn();
      assert.equal(root.querySelector('.jp-recording-time').textContent, '01:05');
      await root.querySelector('.jp-recording-stop').click();
      await recorder.stopping;
      assert.equal(saved.length, 1);
      assert.equal(await saved[0].text(), 'recorded audio');
      assert.equal(attachments.length, 1);
      assert.equal(attachments[0].duration, '01:05');
      assert.equal(memoWrites, 0);
      assert.equal(recorder.state, 'inactive');
      assert.equal(effects.stoppedTracks, 1);
      assert.equal(effects.closedContexts, waveform === 'context-failure' ? 0 : 1);
      assert.equal(effects.timers.size, 0);
      assert.equal(effects.intervals.size, 0);
      assert.equal(effects.frames.size, 0);
      assert.equal(root.querySelector('.jp-recording-bar').hidden, true);
      assert.equal(view.recordingBusy, false);
    });
  });
}

for (const action of ['stop', 'close']) {
  test(`${action} remains available while the realtime worklet module loads`, async () => {
    await withRecordingDevices(async ({ effects }) => {
      const loading = deferred();
      const Context = runtimeWindow.AudioContext;
      runtimeWindow.AudioContext = class extends Context {
        constructor() { super(); this.audioWorklet.addModule = () => loading.promise; }
      };
      const { view, root } = composer();
      view.teardownMap = () => {};
      view.teardownMobileToolbarAutoHide = () => {};
      Object.assign(view.plugin.settings, { sttEndpoint: 'https://example.invalid/transcribe', sttApiKey: 'test-key' });
      let saves = 0;
      view.saveAudioToVault = async () => { saves++; return { path: 'Audio/pending-worklet.webm' }; };
      view.addPendingAudio = () => {};
      const starting = view.startRecordingFn();
      await settle();
      const recorder = TestMediaRecorder.latest;
      assert.equal(recorder.state, 'recording');
      assert.equal(root.querySelector('.jp-recording-bar').hidden, false);
      assert.ok(root.querySelector('.jp-capture-actions').classes.has('is-recording'));
      assert.equal(effects.timers.size, 1);
      if (action === 'close') await view.onClose();
      else await root.querySelector('.jp-recording-stop').click();
      await recorder.stopping;
      loading.resolve(); await starting;
      assert.equal(recorder.state, 'inactive');
      assert.equal(effects.stoppedTracks, 1);
      assert.equal(effects.closedContexts, 1);
      assert.equal(effects.frames.size, 0);
      assert.equal(effects.intervals.size, 0);
      assert.equal(effects.timers.size, 0);
      assert.equal(view.recordingBusy, false);
      assert.equal(saves, 1);
      assert.equal(effects.disconnectedProcessors, 0);
    });
  });
}

test('a rejected realtime worklet keeps local recording and the existing whole-file transcription fallback', async () => {
  await withRecordingDevices(async ({ effects }) => {
    const Context = runtimeWindow.AudioContext;
    runtimeWindow.AudioContext = class extends Context {
      constructor() { super(); this.audioWorklet.addModule = async () => { throw Error('Worklet module blocked'); }; }
    };
    const { view, root } = composer();
    Object.assign(view.plugin.settings, { sttEndpoint: 'https://example.invalid/transcribe', sttApiKey: 'test-key' });
    view.textareaEl.selectionStart = 0; view.textareaEl.selectionEnd = 0;
    view.saveAudioToVault = async () => ({ path: 'Audio/worklet-fallback.webm' });
    view.addPendingAudio = () => {};
    let transcriptions = 0;
    view.transcribeAudio = async blob => { transcriptions++; assert.equal(await blob.text(), 'recorded audio'); return 'Fallback transcript'; };
    await view.startRecordingFn();
    assert.equal(root.querySelector('.jp-recording-bar').hidden, false);
    assert.equal(root.querySelector('.jp-recording-status').textContent, t('capture.recording'));
    assert.equal(effects.intervals.size, 1);
    const recorder = TestMediaRecorder.latest;
    await root.querySelector('.jp-recording-stop').click(); await recorder.stopping;
    assert.equal(transcriptions, 1);
    assert.ok(view.textareaEl.value.includes('Fallback transcript'));
    assert.equal(effects.closedContexts, 1);
    assert.equal(effects.stoppedTracks, 1);
    assert.equal(effects.intervals.size, 0);
    assert.equal(view.recordingBusy, false);
  });
});

test('microphone permission failure restores save availability', async () => {
  const { view } = composer(); view.textareaEl.value = 'Draft';
  await view.startRecordingFn();
  assert.equal(view.recordingBusy, false); assert.equal(view.submitBtn.disabled, false); assert.equal(view.textareaEl.value, 'Draft');
});
test('shortcut hint is hover-only across the entire input card and retains its layout slot', () => {
  const css = assertionCss(path.join(root, 'styles.css'));
  assert.match(css, /\.jp-capture-submit-shortcut\s*\{\s*display:\s*inline-block;\s*opacity:\s*0;/);
  assert.match(css, /\.jp-capture-card:hover \.jp-capture-submit-shortcut,\s*\.jp-capture-card-hovered \.jp-capture-submit-shortcut\s*\{\s*opacity:\s*1;/);
  assert.doesNotMatch(css, /:focus(?:-within|-visible)?[^{}]*\.jp-capture-submit-shortcut/);
});

test('keycap styling is local, non-interactive, responsive and disappears with recording controls', () => {
  const css = assertionCss(path.join(root, 'styles.css'));
  assert.match(css, /\.jp-capture-actions\s*\{[^}]*container-name:\s*jp-composer-actions/s);
  assert.match(css, /@container jp-composer-actions \(max-width: 260px\)\s*\{\s*\.jp-capture-submit-shortcut\s*\{\s*display:\s*none/s);
  assert.match(css, /\.jp-capture-submit-shortcut\s*\{[^}]*background:\s*var\(--background-secondary\)[^}]*pointer-events:\s*none/s);
  assert.match(css, /\.jp-capture-actions\.is-recording \.jp-capture-submit-group\s*\{\s*display:\s*none/s);
});



test('every random prompt is translated in all four languages and preserves the 10/8 pools', () => {
  const inputKeys = JournalCaptureView.INPUT_PLACEHOLDERS;
  const locationKeys = JournalCaptureView.LOCATION_EMPTY_PLACEHOLDERS;
  assert.equal(inputKeys.length, 10); assert.equal(locationKeys.length, 8);
  assert.equal(new Set(inputKeys).size, 10); assert.equal(new Set(locationKeys).size, 8);
  const english = new Map(); setLanguage('en');
  assert.deepEqual(plain(inputKeys.map(key => t(key))), [
    "What's happening?", "What's on your mind?", "What's going on?", 'Got something to jot down?',
    'What just happened?', 'Anything worth remembering?', 'What are you up to?', 'Say something.',
    "What's new?", 'Write it down before it slips away.',
  ]);
  assert.deepEqual(plain(locationKeys.map(key => t(key))), [
    'No footprints on the map yet.', 'Not a single place has found you yet.', 'The map is still blank — for now.',
    'Somewhere, someday. Just not yet.', 'Your atlas is waiting to be written.', 'No dots on the map. No stories to tell.',
    "The world hasn't left a mark here yet.", 'Still waiting for your first coordinate.',
  ]);
  for (const key of [...inputKeys, ...locationKeys]) english.set(key, t(key));
  const originalRandom = runtimeMath.random;
  try {
    for (const language of ['zh', 'zh-TW', 'en', 'ja']) {
      const { view } = composer({ language });
      for (const [keys, picker] of [[inputKeys, 'pickRandomPlaceholder'], [locationKeys, 'pickRandomLocationEmptyPlaceholder']]) {
        for (let i = 0; i < keys.length; i++) {
          runtimeMath.random = () => (i + 0.5) / keys.length;
          const text = view[picker](); assert.equal(text, t(keys[i])); assert.notEqual(text, keys[i]);
          if (language !== 'en') assert.notEqual(text, english.get(keys[i]), `${language}:${keys[i]}`);
        }
      }
    }
    setLanguage('zh'); assert.equal(t(inputKeys[4]), '刚刚发生了什么？'); assert.equal(t('search.onThisDayLastYear'), '去年的今天'); assert.equal(t('search.onThisDayYearsAgo', { years: '3' }), '3 年前的今天'); assert.equal(t('search.randomMemoLabel'), '随机 Memo');
    setLanguage('zh-TW'); assert.equal(t(inputKeys[4]), '剛剛發生了什麼？');
    setLanguage('ja'); assert.equal(t(inputKeys[4]), '今、何がありましたか？');
    setLanguage('en'); assert.equal(t(inputKeys[4]), 'What just happened?');
  } finally { runtimeMath.random = originalRandom; }
});
test('successful save, edit save and cancellation retain the entry hint in every plugin language', async () => {
  const originalRandom = runtimeMath.random, previousMoment = obsidian.moment;
  try {
    for (const language of ['zh', 'zh-TW', 'en', 'ja']) {
      runtimeMath.random = () => 0;
      const { view } = composer({ language });
      assert.equal(view.textareaEl.getAttribute('placeholder'), t(JournalCaptureView.INPUT_PLACEHOLDERS[0]));
      readyToWrite(view); view.plugin.writeJournalEntry = async () => true;
      runtimeMath.random = () => 0.45;
      await view.handleSubmit(); assert.equal(view.textareaEl.placeholder, t(JournalCaptureView.INPUT_PLACEHOLDERS[0]));
      view.editingEntry = { sentinel: 'edit' }; view.textareaEl.value = 'Edited memo';
      view.updateEditedEntry = async () => true; runtimeMath.random = () => 0.65;
      await view.handleSubmit(); assert.equal(view.textareaEl.placeholder, t(JournalCaptureView.INPUT_PLACEHOLDERS[0]));
      view.editingEntry = { sentinel: 'edit' }; view.textareaEl.value = 'Draft';
      runtimeMath.random = () => 0.95; view.cancelEdit();
      assert.equal(view.textareaEl.placeholder, t(JournalCaptureView.INPUT_PLACEHOLDERS[0]));
      assert.equal(view.textareaEl.value, ''); assert.equal(view.editingEntry, null);
    }
  } finally { runtimeMath.random = originalRandom; obsidian.moment = previousMoment; }
});
test('empty location list uses localized random messages without lookup requests', () => {
  const originalRandom = runtimeMath.random;
  try {
    for (const language of ['zh', 'zh-TW', 'en', 'ja']) {
      const { view } = composer({ language });
      view.timelineEl = new Element(); view.locationTitleEl = new Element(); view.locationIndex = new Map();
      for (let i = 0; i < 8; i++) {
        runtimeMath.random = () => (i + 0.5) / 8; view.renderLocationList();
        assert.equal(view.timelineEl.querySelector('.jp-capture-empty').textContent, t(JournalCaptureView.LOCATION_EMPTY_PLACEHOLDERS[i]));
        assert.equal(view.locationIndex.size, 0);
      }
    }
  } finally { runtimeMath.random = originalRandom; }
});
test('language changes affect the next prompt pick without clearing draft, attachments or edit state', () => {
  const originalRandom = runtimeMath.random;
  try {
    runtimeMath.random = () => 0.45;
    const { view } = composer({ language: 'en' });
    view.textareaEl.value = 'User content stays unchanged';
    const image = { path: '照片/photo.png' }, edit = { sentinel: 'editing' };
    view.pendingImages = [image]; view.editingEntry = edit;
    setLanguage('ja');
    assert.equal(view.pickRandomPlaceholder(), t(JournalCaptureView.INPUT_PLACEHOLDERS[4]));
    assert.equal(view.textareaEl.value, 'User content stays unchanged'); assert.equal(view.pendingImages[0], image); assert.equal(view.editingEntry, edit);
  } finally { runtimeMath.random = originalRandom; }
});
test('random prompts follow Obsidian aliases when no manual plugin language is selected', () => {
  const originalRandom = runtimeMath.random;
  try {
    const { view } = composer(); runtimeMath.random = () => 0.45;
    setLanguage('system');
    for (const [host, expected] of [['zh-CN', '刚刚发生了什么？'], ['zh-Hant-HK', '剛剛發生了什麼？'], ['ja-JP', '今、何がありましたか？'], ['fr', 'What just happened?']]) {
      hostLanguage = host; assert.equal(view.pickRandomPlaceholder(), expected);
    }
  } finally { runtimeMath.random = originalRandom; }
});
test('image preview failures use localized explanations and preserve external error details', async () => {
  const { ImagePreviewModal } = loaded.exports;
  try {
    for (const language of ['zh', 'zh-TW', 'en', 'ja']) {
      setLanguage(language); const modal = new ImagePreviewModal({}, 'blob:test');
      previewDecodeFails = true;
      await assert.rejects(modal.toPng(new Blob(['image'])), error => error.message === t('preview.errorDecodeFailed'));
      previewDecodeFails = false; previewCanvas = { getContext: () => null };
      await assert.rejects(modal.toPng(new Blob(['image'])), error => error.message === t('preview.errorCanvasUnavailable'));
      previewCanvas = { getContext: () => ({ drawImage() {} }), toBlob: fn => fn(null) };
      await assert.rejects(modal.toPng(new Blob(['image'])), error => error.message === t('preview.errorEncodeFailed'));
      notices.length = 0; await modal.copyCurrentImageLink();
      assert.ok(notices.at(-1).includes(t('preview.errorNoVaultPath'))); assert.ok(!notices.at(-1).includes('no vault path'));
      modal.currentBlob = async () => { throw 'EXTERNAL_IMAGE_FAILURE_421'; };
      await modal.copyCurrentImage();
      assert.ok(notices.at(-1).includes('EXTERNAL_IMAGE_FAILURE_421'));
      assert.ok(notices.at(-1).includes(t('notice.imageCopyFailed', { error: 'EXTERNAL_IMAGE_FAILURE_421' }).replace(/^❌\s*/, '')));
    }
  } finally { previewDecodeFails = false; previewCanvas = null; }
});
test('Koda bridge supports desktop/mobile openComposerWithContext and retains translated error details', async () => {
  const { isMyClaudianAvailable, openMemoInMyClaudian } = loaded.exports;
  const seed = { text: '原始 Memo', date: '2026-01-01', timestamp: '12:00', notePath: 'Daily Note/2026-01-01.md' };

  obsidian.Platform.isMobile = false;
  try {
    const kodaDesktopCalls = [];
    const kodaDesktopApp = {
      plugins: {
        enabledPlugins: new Set(['koda']),
        plugins: { koda: { async openComposerWithContext(payload) { kodaDesktopCalls.push(payload); return true; } } },
      },
    };
    assert.equal(isMyClaudianAvailable(kodaDesktopApp), true);
    assert.equal(await openMemoInMyClaudian(kodaDesktopApp, seed), true);
    assert.deepEqual(JSON.parse(JSON.stringify(kodaDesktopCalls)), [{
      kind: 'memo',
      date: '2026-01-01',
      timestamp: '12:00',
      text: '原始 Memo',
      notePath: 'Daily Note/2026-01-01.md',
    }]);

    const desktopCalls = [];
    const desktopApp = {
      plugins: {
        enabledPlugins: new Set(['myclaudian']),
        plugins: { myclaudian: { async openComposerWithContext(payload) { desktopCalls.push(payload); return true; } } },
      },
    };
    assert.equal(isMyClaudianAvailable(desktopApp), true);
    assert.equal(await openMemoInMyClaudian(desktopApp, seed), true);
    assert.deepEqual(JSON.parse(JSON.stringify(desktopCalls)), [{
      kind: 'memo',
      date: '2026-01-01',
      timestamp: '12:00',
      text: '原始 Memo',
      notePath: 'Daily Note/2026-01-01.md',
    }]);

    obsidian.Platform.isMobile = true;
    const kodaMobileCalls = [];
    const kodaMobileApp = {
      plugins: {
        enabledPlugins: new Set(['koda']),
        plugins: { koda: { async openComposerWithContext(payload) { kodaMobileCalls.push(payload); return true; } } },
      },
    };
    assert.equal(isMyClaudianAvailable(kodaMobileApp), true);
    assert.equal(await openMemoInMyClaudian(kodaMobileApp, { ...seed, notePath: null }), true);
    assert.deepEqual(JSON.parse(JSON.stringify(kodaMobileCalls)), [{ kind: 'memo', date: '2026-01-01', timestamp: '12:00', text: '原始 Memo' }]);

    const mobileCalls = [];
    const mobileApp = {
      plugins: {
        enabledPlugins: new Set(['myclaudian-remote']),
        plugins: { 'myclaudian-remote': { async openComposerWithContext(payload) { mobileCalls.push(payload); return true; } } },
      },
    };
    assert.equal(isMyClaudianAvailable(mobileApp), true);
    assert.equal(await openMemoInMyClaudian(mobileApp, { ...seed, notePath: null }), true);
    assert.deepEqual(JSON.parse(JSON.stringify(mobileCalls)), [{ kind: 'memo', date: '2026-01-01', timestamp: '12:00', text: '原始 Memo' }]);

    notices.length = 0;
    assert.equal(await openMemoInMyClaudian({ plugins: { enabledPlugins: new Set(), plugins: {} } }, seed), false);
    assert.ok(notices.at(-1).includes(t('myclaudian.unavailable')));

    obsidian.Platform.isMobile = false;
    for (const language of ['zh', 'zh-TW', 'en', 'ja']) {
      setLanguage(language); notices.length = 0;
      const app = { plugins: { plugins: { myclaudian: { async openComposerWithContext() { throw 'EXTERNAL_CRAFTIAN_FAILURE_422'; } } } } };
      assert.equal(await openMemoInMyClaudian(app, seed), false);
      assert.ok(notices.at(-1).includes(t('myclaudian.sendError', { error: 'EXTERNAL_CRAFTIAN_FAILURE_422' }).replace(/^❌\s*/, '')));
      assert.ok(notices.at(-1).includes('EXTERNAL_CRAFTIAN_FAILURE_422'));
    }
  } finally {
    obsidian.Platform.isMobile = false;
  }
});


// Zen behavior uses the real composer/save handlers; no user-vault writes.
test('desktop Zen toggle sits directly after mention, preserves draft and attachments, and persists both choices', async () => {
  for (const mac of [true, false]) {
    const { view, root } = composer({ mac });
    const saved = [];
    view.plugin.saveSettings = async () => saved.push(view.plugin.settings.captureZenMode);
    const row = root.querySelector('.jp-capture-button-row');
    const mention = row.children.findIndex(child => child.classes.has('jp-capture-mention-btn'));
    assert.equal(row.children[mention + 1], view.zenBtn);
    assert.equal(view.zenBtn.getAttribute('title'), undefined);
    assert.equal(view.zenBtn.getAttribute('aria-label'), t('capture.enterZen'));
    assert.equal(view.zenBtn.icon, 'maximize');
    view.setToolbarHidden = () => {};
    view.textareaEl.value = 'Keep this draft'; view.textareaEl.selectionStart = 4;
    const image = { path: 'test.jpg' }; view.pendingImages = [image];
    await view.zenBtn.click(); await view.zenSaveQueue;
    assert.equal(view.zenMode, true); assert.equal(root.classes.has('jp-capture-zen'), true);
    assert.equal(view.zenBtn.getAttribute('aria-pressed'), 'true'); assert.equal(view.zenBtn.icon, 'minimize');
    assert.equal(view.textareaEl.value, 'Keep this draft'); assert.equal(view.textareaEl.selectionStart, 4);
    assert.equal(view.pendingImages[0], image); assert.equal(focused, view.textareaEl);
    await view.zenBtn.click(); await view.zenSaveQueue;
    assert.equal(view.zenMode, false); assert.equal(root.classes.has('jp-capture-zen'), false);
    assert.equal(view.zenBtn.getAttribute('aria-pressed'), 'false'); assert.equal(view.zenBtn.icon, 'maximize');
    assert.deepEqual(saved, [true, false]); assert.equal(view.pendingImages[0], image);
  }
});

test('remembered Zen state restores before initial timeline render and performs no startup save', async () => {
  for (const mobile of [false, true]) for (const enabled of [true, false]) {
    const expected = enabled && !mobile;
    const view = Object.create(JournalCaptureView.prototype);
    view.containerEl = new Element(); view.containerEl.createDiv(); const root = view.containerEl.createDiv();
    view.plugin = { settings: { captureZenMode: enabled }, saveSettings() { assert.fail('Startup must not save'); } };
    view.app = { vault: { on() {} } }; view.registerEvent = () => {}; view.registerDomEvent = () => {};
    for (const name of ['setupMobileRootPadding', 'setupCapturePlaceholder', 'buildZenExitButton', 'setupZenBackdrop', 'buildTabBar', 'buildTimeline', 'setupIntersectionObserver', 'setupMobileToolbarAutoHide', 'loadTagIndex']) view[name] = () => {};
    view.buildInputCard = () => { view.zenBtn = mobile ? null : new Element('button'); };
    view.fullRebuild = async () => { assert.equal(root.classes.has('jp-capture-zen'), expected); };
    obsidian.Platform.isMobile = mobile;
    await view.onOpen(); assert.equal(view.zenMode, expected);
    assert.equal(view.plugin.settings.captureZenMode, enabled);
  }
  obsidian.Platform.isMobile = false;
});

test('phones and tablets have no Zen button, ignore synced Zen and never reset the desktop preference', async () => {
  for (const ios of [false, true]) for (const saved of [false, true]) {
    const { view, root } = composer({ mobile: true, ios });
    view.plugin.settings.captureZenMode = saved;
    view.plugin.saveSettings = async () => assert.fail('Mobile must not persist Zen');
    view.textareaEl.value = 'Mobile draft';
    const image = { path: 'mobile.jpg' }; view.pendingImages = [image];
    assert.equal(view.zenBtn, null);
    assert.equal(root.querySelectorAll('.jp-capture-zen-btn').length, 0);
    const row = root.querySelector('.jp-capture-button-row');
    assert.deepEqual(row.children.map(child => child.getAttribute('aria-label')), [
      t('capture.add'), t('capture.addTag'), t('capture.addMention'), t('capture.addLocation'),
    ]);
    assert.equal(row.children[3], view.geoBtnEl); assert.equal(view.geoBtnEl.icon, 'map-pin');
    assert.equal(root.querySelectorAll('.jp-capture-submit-shortcut').length, 0);
    view.applyZenMode(true); view.toggleZenMode(); await view.zenSaveQueue;
    assert.equal(view.zenMode, false); assert.equal(root.classes.has('jp-capture-zen'), false);
    assert.equal(view.plugin.settings.captureZenMode, saved);
    const escape = keyEvent(view, { key: 'Escape', keyCode: 27, metaKey: false, ctrlKey: false });
    assert.equal(view.handleZenEscape(escape), false); assert.equal(escape.defaultPrevented, false);
    assert.equal(view.textareaEl.value, 'Mobile draft'); assert.equal(view.pendingImages[0], image);
  }
});

test('Zen setting defaults off and survives the real settings save/load path', async () => {
  assert.equal(DEFAULT_SETTINGS.captureZenMode, false);
  for (const enabled of [true, false, undefined]) {
    const plugin = new SparkMemoPlugin({ workspace: { iterateAllLeaves() {} } });
    const stored = enabled === undefined ? { targetHeading: 'Custom' } : { targetHeading: 'Custom', captureZenMode: enabled };
    plugin.loadData = async () => plain(stored);
    await plugin.loadSettings(); assert.equal(plugin.settings.captureZenMode, enabled === true);
    assert.equal(plugin.settings.targetHeading, 'Custom');
    plugin.applyCSSVariables = () => {}; let disk;
    plugin.saveData = async value => { disk = plain(value); };
    plugin.settings.captureZenMode = !plugin.settings.captureZenMode;
    await plugin.saveSettings();
    plugin.loadData = async () => disk;
    await plugin.loadSettings(); assert.equal(plugin.settings.captureZenMode, enabled !== true);
  }
});

test('Zen Escape dismisses suggestions first, does not reopen on keyup, then exits and remembers', async () => {
  for (const popup of ['mention', 'tag']) {
    const { view } = composer(); view.plugin.saveSettings = async () => {};
    view.applyZenMode(true);
    view[popup + 'SuggestRange'] = { start: 0, end: 1 };
    const first = textareaKey(view, { key: 'Escape', keyCode: 27, metaKey: false, ctrlKey: false });
    assert.equal(first.defaultPrevented, true); assert.equal(view.zenMode, true);
    assert.equal(view[popup + 'SuggestRange'], null);
    let reopened = 0;
    view.updateMentionSuggestions = view.updateTagSuggestions = () => reopened++;
    view.textareaEl.listeners.keyup.forEach(fn => fn({ key: 'Escape' })); assert.equal(reopened, 0);
    textareaKey(view, { key: 'Escape', keyCode: 27, metaKey: false, ctrlKey: false });
    await view.zenSaveQueue;
    assert.equal(view.zenMode, false); assert.equal(view.plugin.settings.captureZenMode, false);
  }
});

test('scoped Zen Escape never intercepts IME, repeated keys, modifier keys, other panes or ordinary mode', async () => {
  const { view } = composer(); view.plugin.saveSettings = async () => {}; view.applyZenMode(true);
  const escape = { key: 'Escape', keyCode: 27, metaKey: false, ctrlKey: false };
  for (const extra of [{ isComposing: true }, { key: 'Process' }, { key: 'Unidentified' }, { repeat: true }, { metaKey: true },
    { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { defaultPrevented: true }, { target: new Element() }]) {
    assert.equal(view.handleZenEscape(keyEvent(view, { ...escape, ...extra })), false);
    assert.equal(view.zenMode, true);
  }
  view.inputComposing = true; assert.equal(view.handleZenEscape(keyEvent(view, escape)), false); view.inputComposing = false;
  const binding = view.scope.bindings.find(binding => binding.key === 'Escape');
  assert.deepEqual(plain(binding.modifiers), []);
  const buttonEvent = keyEvent(view, { ...escape, target: view.zenBtn });
  assert.equal(binding.callback(buttonEvent), false); assert.equal(buttonEvent.defaultPrevented, true);
  await view.zenSaveQueue; assert.equal(view.zenMode, false);
  assert.equal(view.handleZenEscape(keyEvent(view, escape)), false);
});

test('Zen cannot navigate to hidden tabs but all normal tabs remain available after exit', () => {
  const { view } = composer(); view.applyZenMode(true);
  for (const tab of ['search', 'tag', 'location', 'stats']) view.switchTab(tab);
  assert.equal(view.currentTab, 'capture');
  view.applyZenMode(false);
  // The existing navigation tests cover real tab contents; this guard must be lifted.
  view.currentTab = 'search'; view.captureTabBtn = new Element(); view.searchTabBtn = new Element();
  view.statsTabBtn = new Element(); view.locationTabBtn = new Element(); view.tagAggTabBtn = new Element();
  for (const field of ['capturePaneEl', 'statsPaneEl', 'searchBarEl', 'locationBarEl', 'tagAggBarEl']) view[field] = new Element();
  view.fullRebuild = async () => {};
  let visits = 0; view.capturePlaceholder = { enter() { visits++; } };
  view.switchTab('capture'); assert.equal(view.currentTab, 'capture'); assert.equal(visits, 1);
  view.switchTab('capture'); assert.equal(visits, 1);
});

test('Zen save and edit keep composer-only mode, clear content, retain focus and skip timeline highlighting', async () => {
  for (const edit of [false, true]) {
    const { view, root } = composer(); readyToWrite(view); view.applyZenMode(true);
    view.textareaEl.focus();
    let writes = 0;
    view.plugin.writeJournalEntry = async () => { writes++; return true; };
    if (edit) { view.editingEntry = {}; view.updateEditedEntry = async () => { writes++; return true; }; }
    await view.handleSubmit();
    assert.equal(writes, 1); assert.equal(view.textareaEl.value, ''); assert.equal(view.zenMode, true);
    assert.equal(root.classes.has('jp-capture-zen'), true); assert.equal(focused, view.textareaEl);
    assert.equal(view.pendingHighlight, null);
  }
});

test('Zen failed/backdated saves keep the correct draft/mode and never steal focus outside the composer', async () => {
  const { view, root } = composer(); readyToWrite(view); view.applyZenMode(true);
  view.plugin.writeJournalEntry = async () => false;
  await view.handleSubmit(); assert.equal(view.textareaEl.value, 'A memo'); assert.equal(view.zenMode, true);
  const outside = new Element(); outside.focus();
  const target = require('moment')().subtract(2, 'days');
  view.pendingCaptureOverride = { date: target, time: '08:42' };
  let rebuilds = 0; view.fullRebuild = async () => rebuilds++;
  view.plugin.writeJournalEntry = async () => true;
  await view.handleSubmit(); assert.equal(view.textareaEl.value, ''); assert.equal(rebuilds, 1);
  assert.equal(view.currentDate.format('YYYY-MM-DD'), target.format('YYYY-MM-DD'));
  assert.equal(root.classes.has('jp-capture-zen'), true); assert.equal(view.pendingHighlight, null);
  assert.equal(focused, outside);
});

test('rapid Zen toggles serialize writes, recover after persistence errors and retain final choice', async () => {
  const { view } = composer(); const gate = deferred(); const saved = [];
  view.plugin.saveSettings = async () => { const state = view.plugin.settings.captureZenMode; saved.push(state); if (saved.length === 1) await gate.promise; };
  view.toggleZenMode(); await settle(); view.toggleZenMode();
  assert.deepEqual(saved, [true]); gate.resolve(); await view.zenSaveQueue;
  assert.deepEqual(saved, [true, false]); assert.equal(view.plugin.settings.captureZenMode, false);
  view.plugin.saveSettings = async () => { throw Error('Test settings failure'); };
  view.toggleZenMode(); await view.zenSaveQueue; assert.ok(notices.at(-1).includes(t('capture.zenSaveFailed')));
  view.plugin.saveSettings = async () => saved.push(view.plugin.settings.captureZenMode);
  view.toggleZenMode(); await view.zenSaveQueue; assert.equal(saved.at(-1), false);
});

test('only Zen removes its fill and border in normal and hovered states', () => {
  const css = assertionCss(path.resolve(__dirname, '../styles.css'));
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const rule = rules.find(([, selectors, body]) => selectors.trim() === '.jp-capture-zen-btn,\n.jp-capture-zen-btn:hover');
  assert.ok(rule, 'Zen-only style override must cover normal and hover');
  assert.match(rule[2], /background:\s*transparent;/);
  assert.match(rule[2], /border:\s*none;/);
  // The original insertion tools still use their existing filled round buttons.
  const shared = rules.find(([, selectors, body]) => selectors.includes('.jp-capture-plus-btn,') && body.includes('background: color-mix'));
  assert.ok(shared); assert.match(shared[2], /border:\s*1px solid/);
});

test('only Zen centers the natural-size composer, with safe scrolling when it exceeds the pane', () => {
  const css = assertionCss(path.resolve(__dirname, '../styles.css'));
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const pane = rules.find(([, selector]) => selector.trim() === '.jp-capture-zen > .jp-pane-capture');
  const card = rules.find(([, selector]) => selector.trim() === '.jp-capture-zen > .jp-pane-capture > .jp-capture-card');
  assert.ok(pane); assert.ok(card);
  assert.match(pane[2], /overflow-y:\s*auto;/);
  assert.match(card[2], /flex-shrink:\s*0;/);
  assert.match(card[2], /margin-block:\s*auto;/);
  assert.doesNotMatch(pane[2] + card[2], /(?:^|;)\s*(?:width|height|font-size|position|transform)\s*:/);
});

test('desktop Zen styles scope hidden tabs/timeline and retain hover, keyboard, touch and recording rules', () => {
  const css = assertionCss(path.resolve(__dirname, '../styles.css'));
  assert.match(css, /\.jp-capture-zen-btn\s*\{\s*opacity:\s*0;\s*pointer-events:\s*none;/);
  assert.match(css, /\.jp-capture-card:hover \.jp-capture-zen-btn,/);
  assert.match(css, /\.jp-capture-card-hovered \.jp-capture-zen-btn,/);
  assert.match(css, /\.jp-capture-zen-btn:focus-visible,/);
  assert.match(css, /\.jp-capture-zen \.jp-capture-zen-btn\s*\{/);
  assert.doesNotMatch(css, /\.is-mobile \.jp-capture-zen-btn/);
  assert.match(css, /@media \(hover: none\)/);
  assert.match(css, /\.jp-capture-zen > \.jp-tab-bar,\s*\.jp-capture-zen > \.jp-pane-capture > \.jp-timeline-scroll\s*\{\s*display:\s*none;/);
  assert.match(css, /\.jp-capture-geo-btn svg,\s*\.jp-capture-zen-btn svg\s*\{[^}]*width:\s*18px;[^}]*flex-shrink:\s*0;/);
  assert.match(css, /\.jp-capture-zen \.jp-capture-actions\.is-recording \.jp-capture-button-row/);
  const rawCss = require('node:fs').readFileSync(path.resolve(__dirname, '../styles.css'), 'utf8');
  assert.match(rawCss, /\.jp-capture-card\.jp-capture-card--compact \.jp-capture-zen-btn[^{]*\{\s*display:\s*none;/);
});

test('Zen background shares in-flight reads and caches coordinates without rendering the Locations tab', async () => {
  const { view } = composer(); const gate = deferred(); let reads = 0; const painted = [];
  view.zenMode = true; view.zenBackdrop = { setLocations: data => painted.push(data) };
  view.collectZenLocations = () => { reads++; return gate.promise; };
  view.renderLocationMap = () => assert.fail('Background must not use interactive map renderer');
  const first = view.refreshZenBackdrop(); const second = view.refreshZenBackdrop();
  assert.equal(first, second); assert.equal(reads, 1);
  const coords = [{latitude:31, longitude:121}]; gate.resolve(coords); await first;
  await view.refreshZenBackdrop(); assert.equal(reads, 1); assert.equal(painted.length, 2);
  assert.equal(view.zenLocations, coords);
});
test('Zen background discards stale reads and ignores results after panel closes', async () => {
  const { view } = composer(); const gate = deferred(); let reads = 0; const painted = [];
  view.zenMode = true; view.zenBackdrop = { setLocations: data => painted.push(data) };
  view.collectZenLocations = () => ++reads === 1 ? gate.promise : Promise.resolve([{latitude:1,longitude:2}]);
  const first = view.refreshZenBackdrop(); view.zenMapRevision++; gate.resolve([{latitude:3,longitude:4}]);
  await first; if (view.zenLocationLoad) await view.zenLocationLoad;
  assert.equal(reads, 2); assert.equal(painted.length, 1); assert.equal(painted[0][0].latitude, 1);
  const closed = deferred(); view.zenLocations = null; view.collectZenLocations = () => closed.promise;
  const pending = view.refreshZenBackdrop(); view.zenClosed = true; closed.resolve([]); await pending;
  assert.equal(painted.length, 1);
});
test('mobile Zen never creates or refreshes a map background', async () => {
  const { view, root } = composer({mobile:true});
  view.setupZenBackdrop(root); assert.equal(view.zenBackdrop, null);
  view.collectZenLocations = () => assert.fail('Mobile must not scan locations');
  await view.refreshZenBackdrop(); view.invalidateZenBackdrop(); assert.equal(view.zenMapRevision, 0);
});

test('desktop corner X exits through the existing Zen toggle without closing the panel or losing draft', async () => {
  const {view, root} = composer(); view.buildZenExitButton(root);
  assert.equal(view.zenCloseBtn.icon, 'x');
  assert.equal(view.zenCloseBtn.getAttribute('aria-label'), t('capture.exitZen'));
  assert.equal(view.zenCloseBtn.getAttribute('title'), undefined);
  const saved=[];view.plugin.saveSettings=async()=>saved.push(view.plugin.settings.captureZenMode);
  view.textareaEl.value='Keep this draft';const image={path:'image.png'};view.pendingImages=[image];
  view.applyZenMode(true);await view.zenCloseBtn.click();await view.zenSaveQueue;
  assert.equal(view.zenMode,false);assert.equal(view.textareaEl.value,'Keep this draft');assert.equal(view.pendingImages[0],image);
  assert.deepEqual(saved,[false]);await view.zenCloseBtn.click();await view.zenSaveQueue;
  assert.deepEqual(saved,[false]); // Hidden button cannot re-enter Zen via a stale click.
});
test('mobile does not create a corner exit button', () => {
  const {view,root}=composer({mobile:true});view.buildZenExitButton(root);
  assert.equal(view.zenCloseBtn,null);assert.equal(root.querySelector('.jp-zen-close-btn'),null);
});
test('corner exit is scoped to Zen background hover and keyboard focus, without fill or normal-layout space', () => {
  const css=assertionCss(path.resolve(__dirname,'../styles.css'));
  assert.match(css,/\.jp-capture-root > \.jp-zen-close-btn\s*\{[^}]*position:\s*absolute;[^}]*display:\s*none;[^}]*background:\s*transparent;/);
  assert.ok(css.includes('.jp-capture-zen:hover:not(.jp-capture-card-hovered) > .jp-zen-close-btn,'));
  assert.match(css,/\.jp-capture-zen > \.jp-zen-close-btn:focus-visible\s*\{\s*opacity:\s*1;\s*pointer-events:\s*auto;/);
});

test('explicit metadata-row state matches all combinations of visible and hidden pills', () => {
  for (let mask = 0; mask < 16; mask++) {
    let hidden;
    const view = Object.create(JournalCaptureView.prototype);
    view.topPillRowEl = {
      children: Array.from({ length: 4 }, (_, i) => ({ matches: () => !(mask & (1 << i)) })),
      toggleClass(name, value) { assert.equal(name, 'jp-capture-top-pill-row--empty'); hidden = value; },
    };
    view.syncTopPillRow(); assert.equal(hidden, mask === 0);
  }
});

test('attachment callbacks stay synchronous and report rejected operations without unhandled promises', async () => {
  const view = Object.create(JournalCaptureView.prototype);
  const previous = notices.length;
  assert.equal(view.runAttachmentAction(() => Promise.reject('test attachment failure')), undefined);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(notices.length, previous + 1);
  assert.ok(notices.at(-1).includes('test attachment failure'));
});

function setupDailyNotesMock(files, momentFn) {
  const dailyPlugin = { enabled: true, instance: { options: { folder: 'Daily', format: 'YYYY-MM-DD' } } };
  const dailyFolder = new TFolder('Daily', files);
  runtimeWindow.app.internalPlugins = {
    plugins: { 'daily-notes': dailyPlugin },
    getPluginById: id => (id === 'daily-notes' ? dailyPlugin : null),
  };
  runtimeWindow.app.vault = {
    getAbstractFileByPath: p => (p === 'Daily' ? dailyFolder : files.find(f => f.path === p) || null),
  };
  runtimeWindow.moment = momentFn;
}

test('showSearchRewind stacks On this day newest-first above single Random Memo, excludes duplicates, and hides On this day when empty', async () => {
  const moment = require('moment');
  const stub = obsidian.moment;
  obsidian.moment = moment;
  const originalInternalPlugins = runtimeWindow.app.internalPlugins;
  const originalVault = runtimeWindow.app.vault;
  const originalWindowMoment = runtimeWindow.moment;
  const originalRandom = runtimeMath.random;
  try {
    setup();
    const today = moment().startOf('day');
    const makeDay = (yearsAgo, daysAgo) => today.clone().subtract(yearsAgo, 'years').subtract(daysAgo, 'days');
    const f2025 = new TFile(`Daily/${makeDay(1, 0).format('YYYY-MM-DD')}.md`);
    const f2023 = new TFile(`Daily/${makeDay(3, 0).format('YYYY-MM-DD')}.md`);
    const fEmptyOtd = new TFile(`Daily/${makeDay(2, 0).format('YYYY-MM-DD')}.md`);
    const fOldRandom = new TFile(`Daily/${makeDay(0, 12).format('YYYY-MM-DD')}.md`);
    const contents = new Map([
      [f2025.path, '## Memo\n- 20:00 2025 night\n- 09:00 2025 morning\n'],
      [f2023.path, '## Memo\n- 11:00 2023 note\n'],
      [fEmptyOtd.path, '## Notes\nnot a memo\n'],
      [fOldRandom.path, '## Memo\n- 15:30 random afternoon\n- 08:15 random morning\n'],
    ]);
    const files = [f2025, f2023, fEmptyOtd, fOldRandom];
    setupDailyNotesMock(files, moment);
    runtimeMath.random = () => 0;

    const view = Object.create(JournalCaptureView.prototype);
    view.buildTabBar(new Element());
    view.timelineEl = new Element();
    view.timelineScrollEl = new Element();
    view.days = [];
    view.currentTab = 'search';
    view.searchActive = true;
    view.searchComposing = false;
    view.searchVersion = 0;
    view.searchQuery = '';
    view.searchFileQueue = [];
    view.searchCursor = 0;
    view.showingSearchRewind = false;
    view.lastRandomMemo = null;
    view.recentRandomDayPaths = [];
    view.plugin = { settings: { ...DEFAULT_SETTINGS } };
    view.app = {
      vault: {
        getAbstractFileByPath: p => files.find(f => f.path === p) || null,
        cachedRead: async f => contents.get(f.path),
      },
    };
    view.renderEntryBody = async (text, bubble) => { bubble.setText(text); };
    for (const method of ['applyImageGrid', 'attachImagePreviews', 'renderFileEmbedCards', 'attachTagClickHandlers', 'registerEntryMenu']) view[method] = () => {};

    await view.showSearchRewind({ rerollRandom: true });
    assert.equal(view.showingSearchRewind, true);
    assert.equal(view.days.length, 3);
    assert.deepEqual(plain(view.days.map(d => [d.reviewKind, d.filePath])), [
      ['on-this-day', f2025.path],
      ['on-this-day', f2023.path],
      ['random-memo', fOldRandom.path],
    ]);
    // On this day shows the full day chronologically with relative year titles; Random Memo shows only 1 entry
    assert.equal(view.days[0].el.querySelector('.jp-timeline-header-title').textContent, t('search.onThisDayLastYear'));
    assert.equal(view.days[1].el.querySelector('.jp-timeline-header-title').textContent, t('search.onThisDayYearsAgo', { years: '3' }));
    assert.deepEqual(view.days[0].el.querySelectorAll('.jp-timeline-bubble').map(b => b.textContent), ['2025 morning', '2025 night']);
    assert.equal(view.days[2].el.querySelectorAll('.jp-timeline-bubble').length, 1);
    assert.equal(view.days[2].el.querySelector('.jp-timeline-header-sub'), null);
    assert.equal(view.lastRandomMemo.filePath, fOldRandom.path);
    assert.equal(view.lastRandomMemo.entry.text, 'random afternoon');

    // When no On this day entries exist, only the single random-memo section is shown
    contents.set(f2025.path, '');
    contents.set(f2023.path, '');
    await view.showSearchRewind({ rerollRandom: true });
    assert.equal(view.days.length, 1);
    assert.equal(view.days[0].reviewKind, 'random-memo');
    assert.equal(view.days[0].filePath, fOldRandom.path);
    assert.equal(view.days[0].el.querySelectorAll('.jp-timeline-bubble').length, 1);
    assert.equal(view.lastRandomMemo.entry.text, 'random morning');
  } finally {
    obsidian.moment = stub;
    runtimeWindow.app.internalPlugins = originalInternalPlugins;
    runtimeWindow.app.vault = originalVault;
    runtimeWindow.moment = originalWindowMoment;
    runtimeMath.random = originalRandom;
  }
});

test('clearing search via button, Escape, or backspace restores the cached random memo without rerolling', async () => {
  const moment = require('moment');
  const stub = obsidian.moment;
  obsidian.moment = moment;
  const originalInternalPlugins = runtimeWindow.app.internalPlugins;
  const originalVault = runtimeWindow.app.vault;
  const originalWindowMoment = runtimeWindow.moment;
  try {
    setup();
    const today = moment().startOf('day');
    const oldDate = today.clone().subtract(10, 'days');
    const cachedFile = new TFile(`Daily/${oldDate.format('YYYY-MM-DD')}.md`);
    const otherFile = new TFile(`Daily/${today.clone().subtract(20, 'days').format('YYYY-MM-DD')}.md`);
    const files = [cachedFile, otherFile];
    const contents = new Map([
      [cachedFile.path, '## Memo\n- 14:46 Previous random memo\n- 16:00 Another memo same day\n'],
      [otherFile.path, '## Memo\n- 09:00 Other day\n'],
    ]);
    setupDailyNotesMock(files, moment);

    const view = Object.create(JournalCaptureView.prototype);
    const root = new Element();
    view.buildTabBar(root);
    view.timelineEl = new Element();
    view.timelineScrollEl = new Element();
    view.timelineScrollEl.scrollTop = 42;
    view.days = [];
    view.currentTab = 'search';
    view.searchActive = true;
    view.searchComposing = false;
    view.searchVersion = 0;
    view.searchQuery = '';
    view.searchFileQueue = [];
    view.searchCursor = 0;
    view.showingSearchRewind = false;
    view.lastRandomMemo = {
      filePath: cachedFile.path,
      date: oldDate,
      entry: { timestamp: '14:46', text: 'Previous random memo', lineIndex: 1 },
    };
    view.recentRandomDayPaths = [cachedFile.path];
    view.plugin = { settings: { ...DEFAULT_SETTINGS } };
    view.app = {
      vault: {
        getAbstractFileByPath: p => files.find(f => f.path === p) || null,
        cachedRead: async f => contents.get(f.path),
      },
    };
    view.renderEntryBody = async (text, bubble) => { bubble.setText(text); };
    for (const method of ['applyImageGrid', 'attachImagePreviews', 'renderFileEmbedCards', 'attachTagClickHandlers', 'registerEntryMenu']) view[method] = () => {};

    // Clear via button after typing a query
    view.searchInputEl.value = 'query';
    (view.searchInputEl.listeners.input || []).forEach(fn => fn({}));
    assert.equal(view.showingSearchRewind, false);
    assert.ok(!view.searchClearBtn.classes.has('is-hidden'));

    await view.searchClearBtn.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(view.lastRandomMemo.filePath, cachedFile.path);
    assert.equal(view.lastRandomMemo.entry.text, 'Previous random memo');
    assert.deepEqual(view.days[0].el.querySelectorAll('.jp-timeline-bubble').map(b => b.textContent), ['Previous random memo']);
    assert.ok(view.searchClearBtn.classes.has('is-hidden'));
    assert.equal(view.showingSearchRewind, true);
    assert.equal(view.timelineScrollEl.scrollTop, 0);

    // Clear via Escape key
    view.searchInputEl.value = 'another';
    (view.searchInputEl.listeners.input || []).forEach(fn => fn({}));
    const esc = view.searchInputEl.key('Escape');
    assert.equal(esc.prevented, true);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(view.lastRandomMemo.filePath, cachedFile.path);
    assert.equal(view.lastRandomMemo.entry.text, 'Previous random memo');
    assert.equal(view.searchInputEl.value, '');
    assert.ok(view.searchClearBtn.classes.has('is-hidden'));

    // Clear via manual backspace input
    view.searchInputEl.value = 'typed';
    (view.searchInputEl.listeners.input || []).forEach(fn => fn({}));
    assert.equal(view.showingSearchRewind, false);
    view.searchInputEl.value = '';
    (view.searchInputEl.listeners.input || []).forEach(fn => fn({}));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(view.lastRandomMemo.filePath, cachedFile.path);
    assert.equal(view.lastRandomMemo.entry.text, 'Previous random memo');
    assert.ok(view.searchClearBtn.classes.has('is-hidden'));
  } finally {
    obsidian.moment = stub;
    runtimeWindow.app.internalPlugins = originalInternalPlugins;
    runtimeWindow.app.vault = originalVault;
    runtimeWindow.moment = originalWindowMoment;
  }
});

test('clearing search rerolls random memo when cached entry is deleted or missing', async () => {
  const moment = require('moment');
  const stub = obsidian.moment;
  obsidian.moment = moment;
  const originalInternalPlugins = runtimeWindow.app.internalPlugins;
  const originalVault = runtimeWindow.app.vault;
  const originalWindowMoment = runtimeWindow.moment;
  try {
    setup();
    const today = moment().startOf('day');
    const deletedDate = today.clone().subtract(10, 'days');
    const fallbackFile = new TFile(`Daily/${today.clone().subtract(20, 'days').format('YYYY-MM-DD')}.md`);
    const files = [fallbackFile];
    setupDailyNotesMock(files, moment);

    const view = Object.create(JournalCaptureView.prototype);
    view.buildTabBar(new Element());
    view.timelineEl = new Element();
    view.timelineScrollEl = new Element();
    view.days = [];
    view.currentTab = 'search';
    view.searchActive = true;
    view.searchComposing = false;
    view.searchVersion = 0;
    view.searchQuery = 'find';
    view.searchFileQueue = [];
    view.searchCursor = 0;
    view.showingSearchRewind = false;
    view.lastRandomMemo = {
      filePath: `Daily/${deletedDate.format('YYYY-MM-DD')}.md`,
      date: deletedDate,
      entry: { timestamp: '14:46', text: 'Deleted entry', lineIndex: 1 },
    };
    view.recentRandomDayPaths = [];
    view.plugin = { settings: { ...DEFAULT_SETTINGS } };
    view.app = {
      vault: {
        getAbstractFileByPath: p => files.find(f => f.path === p) || null,
        cachedRead: async () => '## Memo\n- 15:00 Still here\n',
      },
    };
    view.renderEntryBody = async (text, bubble) => { bubble.setText(text); };
    for (const method of ['applyImageGrid', 'attachImagePreviews', 'renderFileEmbedCards', 'attachTagClickHandlers', 'registerEntryMenu']) view[method] = () => {};

    view.searchInputEl.value = 'find';
    await view.searchClearBtn.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(view.lastRandomMemo.filePath, fallbackFile.path);
    assert.equal(view.lastRandomMemo.entry.text, 'Still here');
    assert.equal(view.days[0].filePath, fallbackFile.path);
  } finally {
    obsidian.moment = stub;
    runtimeWindow.app.internalPlugins = originalInternalPlugins;
    runtimeWindow.app.vault = originalVault;
    runtimeWindow.moment = originalWindowMoment;
  }
});

test('rerollRandomMemo in rewind view replaces only Random Memo, preserves On this day, and scrolls into view', async () => {
  const moment = require('moment');
  const stub = obsidian.moment;
  obsidian.moment = moment;
  const originalInternalPlugins = runtimeWindow.app.internalPlugins;
  const originalVault = runtimeWindow.app.vault;
  const originalWindowMoment = runtimeWindow.moment;
  try {
    setup();
    const today = moment().startOf('day');
    const otdFile = new TFile(`Daily/${today.clone().subtract(1, 'years').format('YYYY-MM-DD')}.md`);
    const dayA = new TFile(`Daily/${today.clone().subtract(10, 'days').format('YYYY-MM-DD')}.md`);
    const dayB = new TFile(`Daily/${today.clone().subtract(20, 'days').format('YYYY-MM-DD')}.md`);
    const files = [otdFile, dayA, dayB];
    const contents = new Map([
      [otdFile.path, '## Memo\n- 10:00 otd\n'],
      [dayA.path, '## Memo\n- 10:00 day A\n'],
      [dayB.path, '## Memo\n- 10:00 day B\n'],
    ]);
    setupDailyNotesMock(files, moment);

    const view = Object.create(JournalCaptureView.prototype);
    view.buildTabBar(new Element());
    view.timelineEl = new Element();
    view.timelineScrollEl = new Element();
    view.days = [];
    view.currentTab = 'search';
    view.searchActive = true;
    view.searchComposing = false;
    view.searchVersion = 0;
    view.searchQuery = '';
    view.searchFileQueue = [];
    view.searchCursor = 0;
    view.showingSearchRewind = false;
    view.lastRandomMemo = null;
    view.recentRandomDayPaths = [];
    view.plugin = { settings: { ...DEFAULT_SETTINGS } };
    view.app = {
      vault: {
        getAbstractFileByPath: p => files.find(f => f.path === p) || null,
        cachedRead: async f => contents.get(f.path),
      },
    };
    view.renderEntryBody = async (text, bubble) => { bubble.setText(text); };
    for (const method of ['applyImageGrid', 'attachImagePreviews', 'renderFileEmbedCards', 'attachTagClickHandlers', 'registerEntryMenu']) view[method] = () => {};

    await view.showSearchRewind({ rerollRandom: true });
    const otdDayRef = view.days[0];
    const otdElRef = otdDayRef.el;
    const firstRandomPath = view.lastRandomMemo.filePath;
    const secondRandomPath = firstRandomPath === dayA.path ? dayB.path : dayA.path;

    const origAppend = view.timelineEl.appendChild.bind(view.timelineEl);
    view.timelineEl.appendChild = child => { child.offsetTop = 240; return origAppend(child); };

    await view.rerollRandomMemo();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(view.days.length, 2);
    assert.equal(view.days[0], otdDayRef);
    assert.equal(view.days[0].el, otdElRef);
    assert.equal(view.days[1].reviewKind, 'random-memo');
    assert.equal(view.lastRandomMemo.filePath, secondRandomPath);
    assert.equal(view.timelineScrollEl.scrollTop, 240);

    // Refreshing the On this day section preserves its review header and chronological order
    contents.set(otdFile.path, '## Memo\n- 19:00 updated night\n- 07:00 updated morning\n');
    await view.refreshDay(view.days[0]);
    assert.equal(view.days[0].el.querySelector('.jp-timeline-header-title').textContent, t('search.onThisDayLastYear'));
    assert.deepEqual(view.days[0].el.querySelectorAll('.jp-timeline-bubble').map(b => b.textContent), ['updated morning', 'updated night']);

    // Refreshing Random Memo keeps it single-entry while intact, then rerolls when that entry is deleted
    contents.set(secondRandomPath, '## Memo\n- 10:00 ' + (secondRandomPath === dayA.path ? 'day A' : 'day B') + '\n- 18:00 added later\n');
    await view.refreshDay(view.days[1]);
    assert.equal(view.days[1].el.querySelectorAll('.jp-timeline-bubble').length, 1);
    assert.equal(view.lastRandomMemo.filePath, secondRandomPath);

    contents.set(secondRandomPath, '## Memo\n- 18:00 added later\n');
    await view.refreshDay(view.days[1]);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(view.days.length, 2);
    assert.equal(view.days[1].reviewKind, 'random-memo');
    assert.equal(view.lastRandomMemo.filePath, firstRandomPath);
  } finally {
    obsidian.moment = stub;
    runtimeWindow.app.internalPlugins = originalInternalPlugins;
    runtimeWindow.app.vault = originalVault;
    runtimeWindow.moment = originalWindowMoment;
  }
});

test('follow-up menu, pill cancellation, flattening, submit block ID write, and edit metadata preservation work end-to-end', async () => {
  const moment = require('moment');
  const stub = obsidian.moment;
  obsidian.moment = moment;
  const originalInternalPlugins = runtimeWindow.app.internalPlugins;
  const originalVault = runtimeWindow.app.vault;
  const originalWindowMoment = runtimeWindow.moment;
  try {
    setup({ language: 'zh' });
    const rootFile = new TFile('Daily/2026-03-01.md');
    const followFile = new TFile('Daily/2026-06-15.md');
    const todayFile = new TFile(`Daily/${moment().format('YYYY-MM-DD')}.md`);
    const files = [rootFile, followFile, todayFile];
    const contents = new Map([
      [rootFile.path, '## Memo\n- 09:00 Initial idea\n'],
      [followFile.path, '## Memo\n- 14:20 Existing follow-up [[2026-03-01#^sm-root01|↩]]\n'],
      [todayFile.path, '## Memo\n'],
    ]);
    setupDailyNotesMock(files, moment);

    const view = Object.create(JournalCaptureView.prototype);
    const root = new Element();
    view.buildTabBar(root);
    view.topPillRowEl = new Element();
    view.followUpPillEl = view.topPillRowEl.createDiv({ cls: 'jp-capture-time-pill jp-followup-pill jp-location-pill--hidden' });
    view.editingPillEl = view.topPillRowEl.createDiv({ cls: 'jp-capture-time-pill jp-location-pill--hidden' });
    view.captureTimePillEl = view.topPillRowEl.createDiv({ cls: 'jp-capture-time-pill jp-location-pill--hidden' });
    view.locationPillEl = view.topPillRowEl.createDiv({ cls: 'jp-capture-time-pill jp-location-pill--hidden' });
    view.metadataHintPillEl = view.topPillRowEl.createDiv({ cls: 'jp-capture-time-pill jp-location-pill--hidden' });
    view.textareaEl = new Element('textarea');
    view.submitBtn = new Element('button');
    view.timelineEl = new Element();
    view.timelineScrollEl = new Element();
    view.capturePaneEl = new Element();
    view.statsPaneEl = new Element();
    view.inputCardEl = view.capturePaneEl.createDiv({ cls: 'jp-capture-card' });
    view.zenBtn = view.inputCardEl.createEl('button');
    view.days = [];
    view.mountedEntryHeads = new Set();
    view.currentTab = 'capture';
    view.activeThreadKey = null;
    view.draftThreadSource = null;
    view.pendingThreadFocusComposer = false;
    view.pendingThreadHighlight = null;
    view.stashedHomeComposer = null;
    view.threadReturnState = null;
    view.editingEntry = null;
    view.pendingFollowUp = null;
    view.pendingImages = [];
    view.processingImages = [];
    view.pendingAudio = [];
    view.pendingFiles = [];
    view.pendingCaptureOverride = null;
    view.pendingLocation = null;
    view.pendingMetadataHint = null;
    view.lastAppliedMetadata = null;
    view.existingEditAttachmentPaths = new Set();
    view.composerSessionVersion = 0;
    view.isSubmitting = false;
    view.recordingBusy = false;
    view.inputComposing = false;
    view.zenMode = false;
    view.threadIndex = null;
    view.threadLoadPromise = null;
    for (const method of [
      'refreshSubmitState', 'autoResizeTextarea', 'renderAttachmentList',
      'renderCaptureTimePill', 'renderLocationPill', 'renderMetadataHintPill',
      'renderEditingPill', 'focusComposer', 'focusZenComposer',
      'rememberUsedTags', 'clearSavedDraft', 'markObservedToday',
      'scheduleThreadIndexRefresh', 'applyImageGrid', 'attachImagePreviews',
      'renderFileEmbedCards', 'attachTagClickHandlers', 'registerEntryMenu',
      'setCardHovered', 'syncComposerCompactState', 'collapseComposerAfterSubmit',
      'clearProcessingImages',
    ]) view[method] = () => {};
    view.renderEntryBody = async (text, bubble) => { bubble.setText(text); };
    view.confirmDiscardIfDirty = async () => true;
    view.hasUnsavedComposerContent = () => view.textareaEl.value.trim().length > 0;
    view.getComposerSnapshot = () => '';
    view.composerHandle = { scrollToEnd() {} };
    view.timelineScrollEl.scrollTo = () => {};
    view.fullRebuild = async () => {};
    const writtenPayloads = [];
    view.plugin = {
      settings: { ...DEFAULT_SETTINGS },
      writeJournalEntry: async (payload, stamp) => {
        writtenPayloads.push(payload);
        contents.set(todayFile.path, `${contents.get(todayFile.path)}- ${stamp} ${payload}\n`);
        return true;
      },
    };
    const modifiedFiles = new Map();
    view.app = {
      vault: {
        getAbstractFileByPath: p => files.find(f => f.path === p) || null,
        read: async f => contents.get(f.path),
        cachedRead: async f => contents.get(f.path),
        modify: async (f, next) => { contents.set(f.path, next); modifiedFiles.set(f.path, next); },
      },
      metadataCache: {
        getFirstLinkpathDest: linkText => files.find(f => f.basename === linkText) || null,
        fileToLinktext: f => f.basename,
      },
    };

    const rootDay = { date: moment('2026-03-01'), el: new Element(), scope: { register() {} }, filePath: rootFile.path };
    const rootEntry = { timestamp: '09:00', text: 'Initial idea', lineIndex: 0 };

    // Context menu includes "追记" with corner-down-right icon
    const menu = view.openEntryMenu({}, rootDay, rootEntry, new Element());
    const followUpItem = menu.items.find(i => i.title === t('capture.menuFollowUp'));
    assert.ok(followUpItem);
    assert.equal(followUpItem.icon, 'corner-down-right');

    // Starting follow-up on a standalone memo opens draft Thread view and stashes home draft
    view.textareaEl.value = 'Unsent home draft';
    await view.startFollowUp(rootDay, rootEntry);
    assert.equal(view.threadBarEl.hidden, false);
    assert.equal(view.activeThreadKey, null);
    assert.ok(view.draftThreadSource);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--in-thread'), true);
    assert.ok(view.timelineEl.querySelector('.jp-thread-composer-slot').contains(view.inputCardEl));
    assert.equal(view.zenBtn.hidden, true);
    assert.equal(view.textareaEl.value, '');
    assert.ok(view.pendingFollowUp);
    assert.equal(modifiedFiles.size, 0);

    // Backing out without submitting never modifies source note and restores home composer + draft
    await view.threadBackBtn.click();
    assert.equal(view.activeThreadKey, null);
    assert.equal(view.draftThreadSource, null);
    assert.equal(view.threadBarEl.hidden, true);
    assert.equal(view.inputCardEl.parentElement, view.capturePaneEl);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--in-thread'), false);
    assert.equal(view.zenBtn.hidden, false);
    assert.equal(view.textareaEl.value, 'Unsent home draft');
    assert.equal(view.pendingFollowUp, null);
    assert.equal(modifiedFiles.size, 0);

    // Submitting a first follow-up in draft mode appends ^sm-xxxxxx to root, writes backlink, and promotes thread
    view.textareaEl.value = '';
    await view.startFollowUp(rootDay, rootEntry);
    view.textareaEl.value = 'New follow-up note';
    await view.handleSubmit();
    const updatedRoot = modifiedFiles.get(rootFile.path);
    assert.match(updatedRoot, /## Memo\n- 09:00 Initial idea \^sm-[a-z0-9]{6}\n/);
    const blockId = updatedRoot.match(/\^(sm-[a-z0-9]{6})/)[1];
    assert.equal(writtenPayloads.length, 1);
    assert.equal(writtenPayloads[0], `New follow-up note [[2026-03-01#^${blockId}|↩]]`);
    assert.equal(view.draftThreadSource, null);
    assert.equal(view.activeThreadKey, `${rootFile.path}#${blockId}`);
    assert.ok(view.timelineEl.querySelector('.jp-thread-composer-slot').contains(view.inputCardEl));

    // Following up on an existing follow-up opens its persisted thread directly
    await view.closeThreadView();
    const followDay = { date: moment('2026-06-15'), el: new Element(), scope: { register() {} }, filePath: followFile.path };
    const existingFollowEntry = { timestamp: '14:20', text: 'Existing follow-up [[2026-03-01#^sm-root01|↩]]', lineIndex: 0 };
    await view.startFollowUp(followDay, existingFollowEntry);
    assert.equal(view.draftThreadSource, null);
    assert.equal(view.pendingFollowUp.existingBlockId, 'sm-root01');
    assert.equal(view.pendingFollowUp.rootFilePath, rootFile.path);
    assert.ok(view.timelineEl.querySelector('.jp-thread-composer-slot').contains(view.inputCardEl));

    // Editing a follow-up entry exits Thread view, strips metadata in composer, and restores it on save
    await view.startEdit(followDay, existingFollowEntry);
    assert.equal(view.activeThreadKey, null);
    assert.equal(view.draftThreadSource, null);
    assert.equal(view.pendingFollowUp, null);
    assert.equal(view.inputCardEl.parentElement, view.capturePaneEl);
    assert.equal(view.textareaEl.value, 'Existing follow-up');
    const saved = await view.updateEditedEntry('Edited follow-up', view.editingEntry);
    assert.equal(saved, true);
    assert.equal(contents.get(followFile.path), '## Memo\n- 14:20 Edited follow-up [[2026-03-01#^sm-root01|↩]]\n');
  } finally {
    obsidian.moment = stub;
    runtimeWindow.app.internalPlugins = originalInternalPlugins;
    runtimeWindow.app.vault = originalVault;
    runtimeWindow.moment = originalWindowMoment;
  }
});

test('thread chip renders inline with count and opens/closes Thread detail view cleanly', async () => {
  const moment = require('moment');
  const stub = obsidian.moment;
  obsidian.moment = moment;
  const originalInternalPlugins = runtimeWindow.app.internalPlugins;
  const originalVault = runtimeWindow.app.vault;
  const originalWindowMoment = runtimeWindow.moment;
  try {
    setup({ language: 'zh' });
    const rootFile = new TFile('Daily/2026-03-01.md');
    const followFile = new TFile('Daily/2026-06-15.md');
    const files = [rootFile, followFile];
    const contents = new Map([
      [rootFile.path, '## Memo\n- 09:00 Root idea ^sm-abc123\n'],
      [followFile.path, '## Memo\n- 18:00 Follow-up thought [[2026-03-01#^sm-abc123|↩]]\n'],
    ]);
    setupDailyNotesMock(files, moment);

    const view = Object.create(JournalCaptureView.prototype);
    const root = new Element();
    view.buildTabBar(root);
    view.capturePaneEl = new Element();
    view.statsPaneEl = new Element();
    view.inputCardEl = view.capturePaneEl.createDiv({ cls: 'jp-capture-card' });
    view.timelineEl = new Element();
    view.timelineScrollEl = new Element();
    view.sentinelEl = new Element('div', { cls: 'jp-timeline-sentinel' });
    view.days = [];
    view.mountedEntryHeads = new Set();
    view.currentTab = 'capture';
    view.activeThreadKey = null;
    view.threadReturnState = null;
    view.threadIndex = null;
    view.threadLoadPromise = null;
    view.recordingBusy = false;
    view.zenMode = false;
    view.plugin = { settings: { ...DEFAULT_SETTINGS } };
    view.app = {
      vault: {
        getAbstractFileByPath: p => files.find(f => f.path === p) || null,
        cachedRead: async f => contents.get(f.path),
      },
      metadataCache: {
        getFirstLinkpathDest: linkText => files.find(f => f.basename === linkText) || null,
      },
    };
    view.renderEntryBody = async (text, bubble) => { bubble.setText(text); };
    for (const method of ['applyImageGrid', 'attachImagePreviews', 'renderFileEmbedCards', 'attachTagClickHandlers', 'registerEntryMenu', 'setCardHovered']) view[method] = () => {};
    view.fullRebuild = async () => {};

    const rootEntry = { timestamp: '09:00', text: 'Root idea ^sm-abc123', lineIndex: 0 };
    const followEntry = { timestamp: '18:00', text: 'Follow-up thought [[2026-03-01#^sm-abc123|↩]]', lineIndex: 0 };
    const rootHead = new Element();
    const followHead = new Element();
    const scope = { register() {} };
    view.attachThreadChipSlot(rootHead, { filePath: rootFile.path, scope }, rootEntry, { cleanText: 'Root idea', blockId: 'sm-abc123', followUpTarget: null });
    view.attachThreadChipSlot(followHead, { filePath: followFile.path, scope }, followEntry, { cleanText: 'Follow-up thought', blockId: null, followUpTarget: { linkText: '2026-03-01', blockId: 'sm-abc123' } });

    await view.loadThreadIndex();
    const rootChip = rootHead.querySelector('.jp-thread-chip');
    const followChip = followHead.querySelector('.jp-thread-chip');
    assert.ok(rootChip);
    assert.ok(followChip);
    assert.equal(rootChip.querySelector('.jp-capture-time-pill-icon').icon, 'waypoints');
    assert.equal(followChip.querySelector('.jp-capture-time-pill-icon').icon, 'waypoints');
    assert.equal(rootChip.getAttribute('aria-label'), t('thread.openThread', { count: '2' }));
    assert.equal(rootChip.getAttribute('title'), undefined);
    assert.equal(rootChip.querySelector('.jp-capture-time-pill-text').textContent, '2');
    assert.equal(followChip.querySelector('.jp-capture-time-pill-text').textContent, '2');

    // Open Thread detail view by clicking the chip
    await rootChip.click();
    assert.equal(view.threadBarEl.hidden, false);
    assert.equal(view.inputCardEl.hidden, false);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--in-thread'), true);
    assert.ok(view.timelineEl.querySelector('.jp-thread-composer-slot').contains(view.inputCardEl));
    assert.ok(view.activeThreadKey.endsWith('#sm-abc123'));
    assert.deepEqual(
      view.timelineEl.querySelectorAll('.jp-timeline-bubble').map(b => b.textContent),
      ['Root idea', 'Follow-up thought'],
    );
    assert.equal(view.timelineEl.querySelectorAll('.jp-thread-jump-btn').length, 2);

    // Clicking back restores capture view and moves inputCardEl back home
    await view.threadBackBtn.click();
    assert.equal(view.activeThreadKey, null);
    assert.equal(view.threadBarEl.hidden, true);
    assert.equal(view.inputCardEl.hidden, false);
    assert.equal(view.inputCardEl.parentElement, view.capturePaneEl);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--in-thread'), false);
  } finally {
    obsidian.moment = stub;
    runtimeWindow.app.internalPlugins = originalInternalPlugins;
    runtimeWindow.app.vault = originalVault;
    runtimeWindow.moment = originalWindowMoment;
  }
});

test('location chip opens two-option menu, launches default maps, drills into same-name memos, and restores caller state', async () => {
  const moment = require('moment');
  const stub = obsidian.moment;
  obsidian.moment = moment;
  const originalInternalPlugins = runtimeWindow.app.internalPlugins;
  const originalVault = runtimeWindow.app.vault;
  const originalWindowMoment = runtimeWindow.moment;
  const originalWindowOpen = runtimeWindow.open;
  try {
    setup({ language: 'zh' });
    const dayOne = new TFile('Daily/2026-06-01.md');
    const dayTwo = new TFile('Daily/2026-06-02.md');
    const files = [dayOne, dayTwo];
    const contents = new Map([
      [dayOne.path, '## Memo\n- 09:00 晨跑 [西湖区](geo:30.2741,120.1551) ^sm-loc001\n'],
      [dayTwo.path, '## Memo\n- 15:30 喝咖啡 [西湖区](geo:30.2592,120.1303) [[2026-06-01#^sm-loc001|↩]]\n- 18:00 散步 [滨江区](geo:30.2084,120.2121)\n'],
    ]);
    setupDailyNotesMock(files, moment);

    const openedUrls = [];
    runtimeWindow.open = (url, target) => { openedUrls.push([url, target]); };

    const view = Object.create(JournalCaptureView.prototype);
    const root = new Element();
    view.containerEl = root;
    view.buildTabBar(root);
    view.capturePaneEl = new Element();
    view.statsPaneEl = new Element();
    view.inputCardEl = view.capturePaneEl.createDiv({ cls: 'jp-capture-card' });
    view.timelineEl = new Element();
    view.timelineScrollEl = new Element();
    view.sentinelEl = new Element('div', { cls: 'jp-timeline-sentinel' });
    view.days = [];
    view.mountedEntryHeads = new Set();
    view.currentTab = 'capture';
    view.currentDate = moment('2026-06-02');
    view.searchActive = false;
    view.searchQuery = '';
    view.showingSearchRewind = false;
    view.searchVersion = 0;
    view.searchDebounceTimer = null;
    view.lastRandomMemo = null;
    view.locationIndex = null;
    view.locationLoading = false;
    view.locationLoadPromise = null;
    view.selectedLocationCity = null;
    view.locationViewMode = 'map';
    view.locationDrilled = false;
    view.locationDrillSource = 'list';
    view.locationReturnState = null;
    view.selectedTag = null;
    view.tagReturnTab = null;
    view.activeThreadKey = null;
    view.threadReturnState = null;
    view.threadIndex = null;
    view.threadLoadPromise = null;
    view.recordingBusy = false;
    view.zenMode = false;
    view.plugin = { settings: { ...DEFAULT_SETTINGS } };
    view.app = {
      vault: {
        getAbstractFileByPath: p => files.find(f => f.path === p) || null,
        cachedRead: async f => contents.get(f.path),
      },
      metadataCache: {
        getFirstLinkpathDest: linkText => files.find(f => f.basename === linkText) || null,
      },
    };
    view.renderEntryBody = async (text, bubble) => { bubble.setText(text); };
    for (const method of ['applyImageGrid', 'attachImagePreviews', 'renderFileEmbedCards', 'attachTagClickHandlers', 'registerEntryMenu', 'setCardHovered']) view[method] = () => {};
    let mapRenderCount = 0;
    view.renderLocationMap = () => { mapRenderCount++; };
    view.teardownMap = () => {};
    view.fullRebuild = async () => {};
    const rewindCalls = [];
    view.showSearchRewind = async (opts) => {
      rewindCalls.push(opts);
      view.showingSearchRewind = true;
      if (opts?.rerollRandom) view.lastRandomMemo = { filePath: dayOne.path, date: moment('2026-06-01'), entry: { timestamp: '09:00', text: '晨跑', lineIndex: 0 } };
    };
    const flushPromises = () => new Promise(resolve => setImmediate(resolve));

    // 1. Chip renders as <button type="button"> with aria-label and no title; placeholder keeps retry button
    const head = new Element();
    const day = { filePath: dayOne.path, date: moment('2026-06-01'), el: new Element(), scope: { register() {} } };
    const entry = { timestamp: '09:00', text: '晨跑 [西湖区](geo:30.2741,120.1551)', lineIndex: 0 };
    const loc = { latitude: 30.2741, longitude: 120.1551, name: '西湖区' };
    view.renderLocationChip(head, day, entry, loc);
    const chip = head.querySelector('.jp-location-chip');
    assert.ok(chip);
    assert.equal(chip.tagName, 'button');
    assert.equal(chip.getAttribute('type'), 'button');
    assert.equal(chip.getAttribute('aria-label'), '西湖区');
    assert.equal(chip.getAttribute('title'), undefined);
    assert.equal(head.querySelector('.jp-capture-time-pill-clear'), null);

    const placeholderHead = new Element();
    view.renderLocationChip(placeholderHead, day, entry, { latitude: 30.2741, longitude: 120.1551, name: t('location.placeholder') });
    assert.ok(placeholderHead.querySelector('.jp-location-chip'));
    assert.ok(placeholderHead.querySelector('.jp-capture-time-pill-clear'));

    // 2. Clicking chip opens Menu with exact order and icons
    await chip.click();
    assert.deepEqual(Menu.latest.items.map(item => item.title), ['查看周边记录', '在地图中打开']);
    assert.deepEqual(Menu.latest.items.map(item => item.icon), ['map-pin', 'external-link']);

    // 3. Selecting "在地图中打开" invokes window.open with maps:// URL
    await Menu.latest.choose('在地图中打开');
    assert.deepEqual(plain(openedUrls), [['maps://?ll=30.2741,120.1551&q=%E8%A5%BF%E6%B9%96%E5%8C%BA', '_blank']]);

    // 4. Cold start from capture tab (locationIndex is null): no map flash, lists same-name memos, Back restores scrollTop
    view.timelineScrollEl.scrollTop = 240;
    await chip.click();
    await Menu.latest.choose('查看周边记录');
    await flushPromises();
    assert.equal(mapRenderCount, 0);
    assert.equal(view.currentTab, 'location');
    assert.equal(view.locationDrilled, true);
    assert.equal(view.selectedLocationCity, '西湖区');
    assert.equal(view.locationTitleEl.textContent, '西湖区');
    assert.deepEqual(
      view.timelineEl.querySelectorAll('.jp-timeline-bubble').map(b => b.textContent),
      ['喝咖啡', '晨跑'],
    );
    await view.locationBackBtn.click();
    await flushPromises();
    assert.equal(view.currentTab, 'capture');
    assert.equal(view.locationBarEl.hidden, true);
    assert.equal(view.inputCardEl.hidden, false);
    assert.equal(view.timelineScrollEl.scrollTop, 240);

    // 5. From search empty state: Back restores rewind without rerolling lastRandomMemo and restores scrollTop
    view.switchTab('search');
    await flushPromises();
    const initialRandom = view.lastRandomMemo;
    assert.ok(initialRandom);
    view.timelineScrollEl.scrollTop = 180;
    await chip.click();
    await Menu.latest.choose('查看周边记录');
    await flushPromises();
    assert.equal(view.currentTab, 'location');
    await view.locationBackBtn.click();
    await flushPromises();
    assert.equal(view.currentTab, 'search');
    assert.equal(view.searchBarEl.hidden, false);
    assert.equal(view.lastRandomMemo, initialRandom);
    assert.deepEqual(plain(rewindCalls.slice(-1)), [{ rerollRandom: false }]);
    assert.equal(view.timelineScrollEl.scrollTop, 180);

    // 6. From Thread detail view: Back returns to Thread first, then Thread Back returns to original tab
    view.switchTab('capture');
    await flushPromises();
    view.openThreadView(`${dayOne.path}#sm-loc001`);
    await flushPromises();
    view.timelineScrollEl.scrollTop = 95;
    await chip.click();
    await Menu.latest.choose('查看周边记录');
    await flushPromises();
    assert.equal(view.currentTab, 'location');
    assert.equal(view.activeThreadKey, null);
    await view.locationBackBtn.click();
    await flushPromises();
    assert.ok(view.activeThreadKey && view.activeThreadKey.endsWith('#sm-loc001'));
    assert.equal(view.threadBarEl.hidden, false);
    assert.equal(view.timelineScrollEl.scrollTop, 95);
    await view.threadBackBtn.click();
    await flushPromises();
    assert.equal(view.activeThreadKey, null);
    assert.equal(view.currentTab, 'capture');
    assert.equal(view.inputCardEl.hidden, false);
  } finally {
    obsidian.moment = stub;
    runtimeWindow.app.internalPlugins = originalInternalPlugins;
    runtimeWindow.app.vault = originalVault;
    runtimeWindow.moment = originalWindowMoment;
    runtimeWindow.open = originalWindowOpen;
  }
});

test('clearing search query while Daily Notes plugin is disabled resets query state cleanly', async () => {
  setup();
  const view = Object.create(JournalCaptureView.prototype);
  const root = new Element();
  view.buildTabBar(root);
  view.timelineEl = new Element();
  view.timelineScrollEl = new Element();
  view.days = [];
  view.currentTab = 'search';
  view.searchActive = true;
  view.showingSearchRewind = false;
  view.searchVersion = 0;
  view.searchQuery = 'hello';
  view.searchInputEl.value = 'hello';
  view.updateSearchActionBtn();
  assert.ok(!view.searchClearBtn.classes.has('is-hidden'));

  view.plugin = { settings: { ...DEFAULT_SETTINGS } };
  view.app = { internalPlugins: { plugins: {} } };
  const originalInternalPlugins = runtimeWindow.app.internalPlugins;
  try {
    runtimeWindow.app.internalPlugins = { plugins: {} };
    await view.searchClearBtn.click();
    assert.equal(view.searchInputEl.value, '');
    assert.equal(view.searchQuery, '');
    assert.ok(view.searchClearBtn.classes.has('is-hidden'));
    assert.equal(view.showingSearchRewind, false);
  } finally {
    runtimeWindow.app.internalPlugins = originalInternalPlugins;
  }
});

test('markEndOfTimeline and resetTimelineSentinel keep the same sentinel element instance for observer stability', () => {
  const view = Object.create(JournalCaptureView.prototype);
  const sentinel = new Element('div', { cls: 'jp-timeline-sentinel' });
  view.sentinelEl = sentinel;
  view.markEndOfTimeline();
  assert.equal(view.sentinelEl, sentinel);
  assert.ok(!sentinel.classes.has('jp-timeline-sentinel'));
  assert.ok(sentinel.classes.has('jp-timeline-end'));
  view.resetTimelineSentinel();
  assert.equal(view.sentinelEl, sentinel);
  assert.ok(!sentinel.classes.has('jp-timeline-end'));
  assert.ok(sentinel.classes.has('jp-timeline-sentinel'));
});

test('positionSuggestPopup clamps left with actual popup width and flips using capture root bounds', () => {
  const view = Object.create(JournalCaptureView.prototype);
  const rootEl = { getBoundingClientRect: () => ({ top: 100, bottom: 500, left: 0, right: 400, width: 400, height: 400 }) };
  let wrapperRect = { top: 120, bottom: 200, left: 20, right: 394, width: 374, height: 80 };
  view.inputWrapperEl = {
    getBoundingClientRect: () => wrapperRect,
    closest: sel => (sel === '.jp-capture-root' ? rootEl : null),
  };
  let coords = { top: 140, bottom: 160, left: 300, right: 308 };
  view.textareaEl = { getCoordsAtPos: () => coords };

  const previousInnerHeight = runtimeWindow.innerHeight;
  runtimeWindow.innerHeight = 1000;
  try {
    const setCssStyles = function setCssStyles(styles) { Object.assign(this.style, styles); };
    const popup = { style: { left: '234px', top: '0px' }, setCssStyles, offsetWidth: 260, offsetHeight: 160 };
    const seenLeftAtMeasure = [];
    Object.defineProperty(popup, 'offsetWidth', {
      get() { seenLeftAtMeasure.push(popup.style.left); return 260; },
    });
    view.positionSuggestPopup(popup, 10);
    assert.deepEqual(seenLeftAtMeasure, ['0px']);
    assert.equal(popup.style.left, '114px');
    assert.equal(popup.style.top, '42px');

    const narrowPopup = { style: { left: '99px', top: '0px' }, setCssStyles, offsetWidth: 140, offsetHeight: 120 };
    view.positionSuggestPopup(narrowPopup, 10);
    assert.equal(narrowPopup.style.left, '234px');

    wrapperRect = { top: 120, bottom: 200, left: 20, right: 220, width: 200, height: 80 };
    const fitPopup = { style: { left: '80px', top: '0px' }, setCssStyles, offsetWidth: 200, offsetHeight: 120 };
    view.positionSuggestPopup(fitPopup, 10);
    assert.equal(fitPopup.style.left, '0px');

    // Near capture root bottom (even with tall viewport), flip upward because spaceAbove > spaceBelow.
    coords = { top: 380, bottom: 400, left: 40, right: 48 };
    const flipPopup = { style: { left: '0px', top: '0px' }, setCssStyles, offsetWidth: 180, offsetHeight: 160 };
    view.positionSuggestPopup(flipPopup, 10);
    assert.equal(flipPopup.style.top, '96px');
  } finally {
    runtimeWindow.innerHeight = previousInnerHeight;
  }
});

test('renderTagSuggestList and renderMentionSuggestList scroll popup internally without scrollIntoView', () => {
  const prevGetComputedStyle = runtimeWindow.getComputedStyle;
  runtimeWindow.getComputedStyle = () => ({ paddingTop: '4px', paddingBottom: '4px' });
  try {
    const view = Object.create(JournalCaptureView.prototype);
    const makePopup = (clientHeight, scrollTop) => {
      const popup = new Element();
      popup.clientHeight = clientHeight;
      popup.scrollTop = scrollTop;
      return popup;
    };
    let scrollIntoViewCalls = 0;
    const attachMetrics = (popup, itemHeight = 28) => {
      popup.children.forEach((child, idx) => {
        child.offsetTop = 4 + idx * itemHeight;
        child.offsetHeight = itemHeight;
        child.scrollIntoView = () => { scrollIntoViewCalls++; };
      });
    };

    const tagPopup = makePopup(100, 0);
    view.tagSuggestEl = tagPopup;
    view.tagSuggestMatches = ['#a', '#b', '#c', '#d', '#e', '#f'];
    view.tagSuggestIndex = 4;
    const origTagCreateDiv = tagPopup.createDiv.bind(tagPopup);
    tagPopup.createDiv = opts => {
      const el = origTagCreateDiv(opts);
      const idx = tagPopup.children.length - 1;
      el.offsetTop = 4 + idx * 28;
      el.offsetHeight = 28;
      el.scrollIntoView = () => { scrollIntoViewCalls++; };
      return el;
    };
    view.renderTagSuggestList();
    attachMetrics(tagPopup);
    // Item 4: top=116, bottom=144, padBottom=4 => scrollTop = 148 - 100 = 48.
    assert.equal(tagPopup.scrollTop, 48);

    view.tagSuggestIndex = 0;
    view.renderTagSuggestList();
    // Item 0: top=4, padTop=4 => scrollTop = 0.
    assert.equal(tagPopup.scrollTop, 0);

    const mentionPopup = makePopup(100, 0);
    view.mentionSuggestEl = mentionPopup;
    view.mentionSuggestMatches = [
      { basename: 'One' }, { basename: 'Two' }, { basename: 'Three' },
      { basename: 'Four' }, { basename: 'Five' },
    ];
    view.mentionSuggestIndex = 3;
    const origMentionCreateDiv = mentionPopup.createDiv.bind(mentionPopup);
    mentionPopup.createDiv = opts => {
      const el = origMentionCreateDiv(opts);
      const idx = mentionPopup.children.length - 1;
      el.offsetTop = 4 + idx * 28;
      el.offsetHeight = 28;
      el.scrollIntoView = () => { scrollIntoViewCalls++; };
      return el;
    };
    view.renderMentionSuggestList();
    // Item 3: top=88, bottom=116, padBottom=4 => scrollTop = 120 - 100 = 20.
    assert.equal(mentionPopup.scrollTop, 20);
    assert.equal(scrollIntoViewCalls, 0);
    const firstMentionItem = mentionPopup.children[0];
    assert.ok(firstMentionItem.classes.has('jp-mention-suggest-item'));
    assert.equal(firstMentionItem.children[0].icon, 'file-text');
    assert.equal(firstMentionItem.children[0].getAttribute('aria-hidden'), 'true');
    assert.equal(firstMentionItem.children[0].getAttribute('title'), undefined);
    assert.equal(firstMentionItem.children[1].textContent, 'One');
  } finally {
    runtimeWindow.getComputedStyle = prevGetComputedStyle;
  }
});

test('styles clip capture root overflow and bound suggest popup width within wrapper', () => {
  const rawCss = require('node:fs').readFileSync(path.resolve(__dirname, '../styles.css'), 'utf8');
  assert.match(rawCss, /\.jp-capture-root\.jp-capture-root\.jp-capture-root\s*\{[^}]*overflow:\s*clip;/);
  assert.match(rawCss, /\.jp-tag-suggest\s*\{[^}]*box-sizing:\s*border-box;/);
  assert.match(rawCss, /\.jp-tag-suggest\s*\{[^}]*min-width:\s*min\(140px,\s*100%\);/);
  assert.match(rawCss, /\.jp-tag-suggest\s*\{[^}]*max-width:\s*min\(260px,\s*100%\);/);
});

test('startEdit places caret at end, scrolls composer to bottom, and keeps caret when refocusing same entry', async () => {
  const { view } = composer();
  const scrolled = [];
  view.currentTab = 'capture';
  view.app.vault.getAbstractFileByPath = () => null;
  view.timelineScrollEl = { scrollTo(opts) { scrolled.push(opts); } };
  view.textareaEl.scrollHeight = 320;
  const day = { filePath: 'Daily Note/2026-12-23.md' };
  const entry = {
    lineIndex: 5,
    timestamp: '10:30',
    text: '第一行内容\n- 第二行列表\n![[Daily Note/attachments/photo.png]]\n[上海](geo:31.2304,121.4737)',
  };
  const expected = '第一行内容\n- 第二行列表';

  await view.startEdit(day, entry);
  assert.equal(view.textareaEl.value, expected);
  assert.equal(focused, view.textareaEl);
  assert.equal(view.textareaEl.selectionStart, expected.length);
  assert.equal(view.textareaEl.selectionEnd, expected.length);
  assert.equal(view.textareaEl.scrollTop, 320);
  assert.deepEqual(plain(scrolled), [{ top: 0, behavior: 'smooth' }]);

  focused = null;
  view.textareaEl.setSelectionRange(2, 2);
  await view.startEdit(day, entry);
  assert.equal(focused, view.textareaEl);
  assert.equal(view.textareaEl.selectionStart, 2);
  assert.equal(view.textareaEl.selectionEnd, 2);
});

test('capture composer CodeMirror branch moves cursor to end on write, delegates focus, and scrolls scrollDOM', () => {
  const src = require('node:fs').readFileSync(path.resolve(__dirname, '../src/capture-composer.ts'), 'utf8');
  assert.match(src, /selection:\s*EditorSelection\.cursor\(text\.length\)/);
  assert.match(src, /focus\(\)\s*\{\s*if\s*\(destroyed\)\s*return;\s*editor\.focus\(\);\s*\}/);
  assert.match(src, /scrollToEnd\(\)\s*\{\s*if\s*\(destroyed\)\s*return;\s*editor\.scrollDOM\.scrollTop\s*=\s*editor\.scrollDOM\.scrollHeight;\s*\}/);
  assert.match(src, /if\s*\(\s*!publishingInput\s*&&\s*event\.isTrusted\s*\)\s*event\.stopImmediatePropagation\(\)/);
});

test('toolbar # and @ buttons insert triggers, add leading space for @, open suggestions, and survive refocus blur race', async () => {
  const { view, root } = composer();
  view.getVaultTags = () => [{ tag: '#work', count: 3 }];
  view.loadTagIndex = async () => {};
  view.app.vault.getMarkdownFiles = () => [{ basename: 'Daily Plan', path: 'Daily Plan.md', stat: { mtime: 100 } }];
  view.app.workspace = { getLeavesOfType: () => [] };
  view.positionSuggestPopup = () => {};
  view.scrollSuggestItemIntoView = () => {};
  view.scheduleDraftSave = () => {};

  const tagBtn = root.querySelector('.jp-capture-tag-btn');
  const mentionBtn = root.querySelector('.jp-capture-mention-btn');
  assert.ok(tagBtn && mentionBtn);

  // Clicking # on empty composer inserts #, moves caret, enables submit, and opens tag popup.
  await tagBtn.click();
  assert.equal(view.textareaEl.value, '#');
  assert.equal(view.textareaEl.selectionStart, 1);
  assert.equal(view.textareaEl.selectionEnd, 1);
  assert.equal(view.submitBtn.disabled, false);
  assert.deepEqual(plain(view.tagSuggestRange), { start: 0, end: 1 });
  assert.deepEqual(plain(view.tagSuggestMatches), ['#work']);

  // Reset composer and click @ on empty composer.
  view.textareaEl.value = '';
  view.textareaEl.setSelectionRange(0, 0);
  view.closeTagSuggest();
  view.refreshSubmitState();
  await mentionBtn.click();
  assert.equal(view.textareaEl.value, '@');
  assert.equal(view.textareaEl.selectionStart, 1);
  assert.equal(view.textareaEl.selectionEnd, 1);
  assert.equal(view.submitBtn.disabled, false);
  assert.deepEqual(plain(view.mentionSuggestRange), { start: 0, end: 1 });
  assert.equal(view.mentionSuggestMatches.length, 1);
  assert.equal(view.mentionSuggestMatches[0].basename, 'Daily Plan');

  // Clicking @ right after non-whitespace text inserts a leading space so the popup triggers.
  view.closeMentionSuggest();
  view.textareaEl.value = '今天看了';
  view.textareaEl.setSelectionRange(4, 4);
  await mentionBtn.click();
  assert.equal(view.textareaEl.value, '今天看了 @');
  assert.equal(view.textareaEl.selectionStart, 6);
  assert.equal(view.textareaEl.selectionEnd, 6);
  assert.deepEqual(plain(view.mentionSuggestRange), { start: 5, end: 6 });

  // If focus returns to textarea before the deferred blur callback runs, popup stays open.
  const prevSetTimeout = runtimeWindow.setTimeout;
  const scheduled = [];
  runtimeWindow.setTimeout = (fn) => { scheduled.push(fn); return scheduled.length; };
  try {
    view.textareaEl.ownerDocument.activeElement = view.textareaEl;
    (view.textareaEl.listeners.blur || []).forEach(fn => fn());
    assert.equal(scheduled.length, 1);
    scheduled.shift()();
    assert.deepEqual(plain(view.mentionSuggestRange), { start: 5, end: 6 });

    // When focus actually left the textarea, blur closes the suggestion popup.
    view.textareaEl.ownerDocument.activeElement = new Element('button');
    (view.textareaEl.listeners.blur || []).forEach(fn => fn());
    assert.equal(scheduled.length, 1);
    scheduled.shift()();
    assert.equal(view.mentionSuggestRange, null);
  } finally {
    runtimeWindow.setTimeout = prevSetTimeout;
  }
});

test('desktop card hover stays stable across macOS Pinyin IME spurious pointerleave and cleans up reliably', () => {
  const { view, root } = composer({ mac: true, mobile: false });
  const registered = [];
  view.registerDomEvent = (target, type, handler) => {
    registered.push({ target, type, handler });
  };
  const docListeners = new Map();
  const winListeners = new Map();
  const mockWin = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      winListeners.set(type, (winListeners.get(type) || []).filter(item => item !== fn));
    },
  };
  const mockDoc = {
    defaultView: mockWin,
    visibilityState: 'visible',
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      docListeners.set(type, (docListeners.get(type) || []).filter(item => item !== fn));
    },
  };
  root.ownerDocument = mockDoc;
  view.inputCardEl.ownerDocument = mockDoc;
  let cardNativeHover = false;
  view.inputCardEl.matches = (sel) => sel === ':hover' ? cardNativeHover : false;
  view.inputCardEl.getBoundingClientRect = () => ({
    left: 100, top: 100, right: 400, bottom: 240, width: 300, height: 140,
  });

  const emitRegistered = (target, type, event = {}) => {
    for (const item of registered) {
      if (item.target === target && item.type === type) item.handler(event);
    }
  };
  const emitTextarea = (type, event = {}) => {
    (view.textareaEl.listeners[type] || []).forEach(fn => fn(event));
  };
  const emitDoc = (type, event = {}) => {
    for (const fn of [...(docListeners.get(type) || [])]) fn(event);
  };
  const hasHovered = () => root.classes.has('jp-capture-card-hovered');

  const prevSetTimeout = runtimeWindow.setTimeout;
  const prevClearTimeout = runtimeWindow.clearTimeout;
  let nextTimerId = 1;
  const timers = new Map();
  runtimeWindow.setTimeout = (fn, delay) => {
    const id = nextTimerId++;
    timers.set(id, { fn, delay });
    return id;
  };
  runtimeWindow.clearTimeout = (id) => {
    timers.delete(id);
  };
  const flushTimers = () => {
    for (const [id, timer] of [...timers.entries()]) {
      timers.delete(id);
      timer.fn();
    }
  };

  try {
    view.setupCardHoverTracking(root);
    assert.equal(hasHovered(), false);

    // 1. Touch pointerenter must not add hovered state.
    emitRegistered(view.inputCardEl, 'pointerenter', { pointerType: 'touch' });
    assert.equal(hasHovered(), false);

    // 2. Mouse pointerenter adds hovered state.
    emitRegistered(view.inputCardEl, 'pointerenter', { pointerType: 'mouse' });
    assert.equal(hasHovered(), true);

    // 3. During composition, spurious leave (relatedTarget null, inside rect) keeps hover;
    //    compositionend + returning pointerenter cancels reconcile timer and keeps hover active.
    emitTextarea('compositionstart');
    cardNativeHover = false;
    emitRegistered(view.inputCardEl, 'pointerleave', {
      pointerType: 'mouse', relatedTarget: null, clientX: 200, clientY: 160,
    });
    assert.equal(hasHovered(), true);
    assert.equal((docListeners.get('pointermove') || []).length, 1);

    emitTextarea('compositionend', { timeStamp: 100 });
    assert.equal(timers.size, 1);
    assert.equal([...timers.values()][0].delay, 150);

    cardNativeHover = true;
    emitRegistered(view.inputCardEl, 'pointerenter', { pointerType: 'mouse' });
    assert.equal(hasHovered(), true);
    assert.equal(timers.size, 0);
    assert.equal((docListeners.get('pointermove') || []).length, 0);

    // 4. Genuine pointerleave (non-null relatedTarget or outside rect) clears immediately even while composing.
    emitTextarea('compositionstart');
    emitRegistered(view.inputCardEl, 'pointerleave', {
      pointerType: 'mouse', relatedTarget: new Element('div'), clientX: 200, clientY: 160,
    });
    assert.equal(hasHovered(), false);

    emitRegistered(view.inputCardEl, 'pointerenter', { pointerType: 'mouse' });
    assert.equal(hasHovered(), true);
    emitRegistered(view.inputCardEl, 'pointerleave', {
      pointerType: 'mouse', relatedTarget: null, clientX: 50, clientY: 160,
    });
    assert.equal(hasHovered(), false);
    emitTextarea('compositionend', { timeStamp: 200 });

    // 5. After a suppressed IME leave, pointermove outside inputCardEl clears hover and removes listener.
    emitRegistered(view.inputCardEl, 'pointerenter', { pointerType: 'mouse' });
    emitTextarea('compositionstart');
    emitRegistered(view.inputCardEl, 'pointerleave', {
      pointerType: 'mouse', relatedTarget: null, clientX: 200, clientY: 160,
    });
    assert.equal(hasHovered(), true);
    assert.equal((docListeners.get('pointermove') || []).length, 1);
    emitDoc('pointermove', { pointerType: 'mouse', target: new Element('div') });
    assert.equal(hasHovered(), false);
    assert.equal((docListeners.get('pointermove') || []).length, 0);
    emitTextarea('compositionend', { timeStamp: 300 });

    // 6. After a suppressed IME leave and compositionend with no returning pointerenter,
    //    150 ms reconcile clears hover when :hover is false, and keeps it when :hover is true.
    emitRegistered(view.inputCardEl, 'pointerenter', { pointerType: 'mouse' });
    emitTextarea('compositionstart');
    emitRegistered(view.inputCardEl, 'pointerleave', {
      pointerType: 'mouse', relatedTarget: null, clientX: 200, clientY: 160,
    });
    emitTextarea('compositionend', { timeStamp: 400 });
    cardNativeHover = false;
    flushTimers();
    assert.equal(hasHovered(), false);
    assert.equal((docListeners.get('pointermove') || []).length, 0);

    emitRegistered(view.inputCardEl, 'pointerenter', { pointerType: 'mouse' });
    emitTextarea('compositionstart');
    emitRegistered(view.inputCardEl, 'pointerleave', {
      pointerType: 'mouse', relatedTarget: null, clientX: 200, clientY: 160,
    });
    emitTextarea('compositionend', { timeStamp: 500 });
    cardNativeHover = true;
    flushTimers();
    assert.equal(hasHovered(), true);
    assert.equal((docListeners.get('pointermove') || []).length, 0);

    // 7. Window blur clears hovered state.
    emitRegistered(mockWin, 'blur');
    assert.equal(hasHovered(), false);

    // 8. compositionstart syncs hovered state when :hover is already true before any pointerenter.
    cardNativeHover = true;
    emitTextarea('compositionstart');
    assert.equal(hasHovered(), true);
    emitTextarea('compositionend', { timeStamp: 600 });
  } finally {
    runtimeWindow.setTimeout = prevSetTimeout;
    runtimeWindow.clearTimeout = prevClearTimeout;
  }
});

test('openEntryMenu includes share card item after follow up, and ShareCardModal manages themes, toggles, persistence, and tooltip policy', async () => {
  const moment = require('moment');
  const prevLocalStorage = runtimeWindow.localStorage;
  const prevCanvas = previewCanvas;
  const store = new Map();
  let drawCount = 0;
  let encodeCount = 0;
  runtimeWindow.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, val) => store.set(key, String(val)),
    removeItem: key => store.delete(key),
  };
  const makeGrad = () => ({ addColorStop() {} });
  const ctx = {
    font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: 'butt', lineJoin: 'miter',
    textAlign: 'left', textBaseline: 'alphabetic', shadowColor: '', shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
    measureText: text => ({ width: String(text).length * 10 }),
    setTransform() { drawCount++; }, createLinearGradient: makeGrad, createRadialGradient: makeGrad,
    fillRect() {}, fillText() {}, drawImage() {}, beginPath() {}, closePath() {},
    moveTo() {}, lineTo() {}, arc() {}, arcTo() {}, quadraticCurveTo() {},
    fill() {}, stroke() {}, clip() {}, save() {}, restore() {}, translate() {}, rotate() {},
  };
  const makeMockCanvas = () => {
    const el = new Element('canvas');
    el.width = 0;
    el.height = 0;
    el.getContext = id => (id === '2d' ? ctx : null);
    el.toBlob = cb => {
      encodeCount++;
      cb(new Blob(['png'], { type: 'image/png' }));
    };
    return el;
  };
  previewCanvas = makeMockCanvas();
  const flushPromises = () => new Promise(resolve => setImmediate(resolve));
  const checkNoTitleAttr = el => {
    assert.equal(el.getAttribute('title'), undefined);
    for (const child of el.children) checkNoTitleAttr(child);
  };

  try {
    setup({ language: 'zh' });
    const view = Object.create(JournalCaptureView.prototype);
    view.plugin = { settings: { ...DEFAULT_SETTINGS } };
    view.app = { vault: { getAbstractFileByPath: () => null }, metadataCache: { getFirstLinkpathDest: () => null } };
    const day = { date: moment('2026-12-26'), filePath: 'Daily/2026-12-26.md', el: new Element(), scope: { register() {} } };
    const entry = { timestamp: '20:43', text: '测试分享卡片 [西湖区](geo:30.2741,120.1551)', lineIndex: 0 };

    const menu = view.openEntryMenu({}, day, entry, new Element());
    const followIdx = menu.items.findIndex(item => item.title === t('capture.menuFollowUp'));
    const shareIdx = menu.items.findIndex(item => item.title === t('shareCard.menuAction'));
    assert.ok(followIdx >= 0);
    assert.equal(shareIdx, followIdx + 1);
    assert.equal(menu.items[shareIdx].icon, 'share-2');

    // Text-only modal renders synchronously on open with no loading text and enabled buttons
    const modal = new ShareCardModal(view.app, {
      date: day.date,
      timestamp: entry.timestamp,
      text: entry.text,
      sourcePath: day.filePath,
      accentColor: '#7c3aed',
    });
    modal.open();
    assert.ok(modal.modalEl.classes.has('jp-share-card-modal'));
    assert.ok(modal.modalEl.classes.has('jp-no-tooltip'));
    checkNoTitleAttr(modal.modalEl);

    const loadingEl = modal.contentEl.querySelector('.jp-share-card-loading');
    const canvasEl = modal.contentEl.querySelector('.jp-share-card-preview-canvas');
    const themeBtns = modal.contentEl.querySelectorAll('.jp-share-theme-btn');
    const toggleBtns = modal.contentEl.querySelectorAll('.jp-share-toggle-btn');
    const actionBtns = modal.contentEl.querySelectorAll('.jp-share-action-btn');
    assert.equal(loadingEl.hidden, true);
    assert.ok(canvasEl && !canvasEl.classes.has('is-hidden'));
    assert.equal(themeBtns.length, 4);
    assert.equal(toggleBtns.length, 3);
    assert.equal(actionBtns.every(btn => btn.disabled === false), true);
    assert.equal(drawCount, 1);
    await flushPromises();
    assert.equal(encodeCount, 1);

    // Switching theme and toggling location never flash loading text or disable action buttons
    await themeBtns[0].click(); // Warm paper
    assert.equal(loadingEl.hidden, true);
    assert.equal(actionBtns.every(btn => btn.disabled === false), true);
    assert.equal(drawCount, 2);

    await toggleBtns[1].click(); // Location off
    assert.equal(loadingEl.hidden, true);
    assert.equal(actionBtns.every(btn => btn.disabled === false), true);
    assert.equal(drawCount, 3);
    await flushPromises();

    const savedPrefs = JSON.parse(store.get('spark-memo-share-card-prefs-v1'));
    assert.equal(savedPrefs.theme, 'paper');
    assert.equal(savedPrefs.showLocation, false);
    assert.ok(encodeCount >= 3);
    modal.close();

    // Modal without location hides Location toggle and restores persisted theme
    previewCanvas = makeMockCanvas();
    const noLocModal = new ShareCardModal(view.app, {
      date: day.date,
      timestamp: entry.timestamp,
      text: '纯文字 memo',
      sourcePath: day.filePath,
      accentColor: '#7c3aed',
    });
    noLocModal.open();
    assert.equal(noLocModal.contentEl.querySelectorAll('.jp-share-toggle-btn').length, 2);
    assert.ok(noLocModal.contentEl.querySelectorAll('.jp-share-theme-btn')[0].classes.has('is-active'));
    assert.equal(noLocModal.contentEl.querySelector('.jp-share-card-loading').hidden, true);
    noLocModal.close();
  } finally {
    runtimeWindow.localStorage = prevLocalStorage;
    previewCanvas = prevCanvas;
  }
});

test('compact composer plus menu, SVG icon clicks, and hidden file inputs avoid stealing focus', async () => {
  const { view, root } = composer({ language: 'zh' });
  view.registerDomEvent = (el, type, fn) => el.addEventListener(type, fn);
  let focusCalls = 0;
  view.focusComposer = () => {
    focusCalls++;
    view.composerFocused = true;
    view.syncComposerCompactState();
  };
  view.setupComposerCompactListeners();
  view.syncComposerCompactState();

  // Initial empty & unfocused state is compact
  assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);

  // Single hidden file input lives under capturePaneEl (root), not inside inputCardEl
  const cardInputs = view.inputCardEl.querySelectorAll('.jp-capture-image-input');
  const rootInputs = root.querySelectorAll('.jp-capture-image-input');
  assert.equal(cardInputs.length, 0);
  assert.equal(rootInputs.length, 1);
  const fileInput = rootInputs[0];
  assert.equal(fileInput.getAttribute('accept'), undefined);
  assert.equal(view.inputCardEl.contains(fileInput), false);

  const bubbleEvent = (target, type) => {
    const event = {
      type,
      target,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
    };
    let curr = target;
    while (curr) {
      curr.dispatchEvent(event);
      if (event.stopped) break;
      curr = curr.parentElement;
    }
    return event;
  };

  // Clicking the "+" button itself or an <svg>/<path> child inside it opens Menu without focusing composer
  const plusBtn = view.inputCardEl.querySelector('.jp-capture-plus-btn');
  assert.ok(plusBtn);
  const svgEl = plusBtn.createEl('svg');
  const pathEl = svgEl.createEl('path');

  Menu.latest = undefined;
  bubbleEvent(plusBtn, 'click');
  assert.ok(Menu.latest);
  assert.equal(focusCalls, 0);
  assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);

  Menu.latest = undefined;
  bubbleEvent(pathEl, 'click');
  assert.ok(Menu.latest);
  assert.equal(focusCalls, 0);
  assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);

  // Also guard a non-Element target (e.g. Text node) whose parentElement is plusBtn
  const textNodeTarget = { parentElement: plusBtn, dispatchEvent() {} };
  bubbleEvent(textNodeTarget, 'click');
  assert.equal(focusCalls, 0);
  assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);

  // Merged plus menu shows "上传图片或文件" and "录音" and triggers the single file input without focusing composer
  let fileClicks = 0;
  fileInput.addEventListener('click', () => { fileClicks++; });
  fileInput.click = () => { bubbleEvent(fileInput, 'click'); };

  Menu.latest = undefined;
  bubbleEvent(plusBtn, 'click');
  assert.deepEqual(Menu.latest.items.map(item => item.title), [t('capture.uploadImageOrFile'), t('capture.recordAudio')]);
  assert.deepEqual(Menu.latest.items.map(item => item.icon), ['paperclip', 'mic']);
  await Menu.latest.choose(t('capture.uploadImageOrFile'));
  assert.equal(fileClicks, 1);
  assert.equal(focusCalls, 0);
  assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);

  // focusin inside .jp-capture-actions does not expand compact card
  bubbleEvent(plusBtn, 'focusin');
  assert.equal(view.composerFocused, false);
  assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);

  // Clicking input wrapper expands via focusComposer
  const wrapper = view.inputCardEl.querySelector('.jp-capture-input-wrapper');
  assert.ok(wrapper);
  bubbleEvent(wrapper, 'click');
  assert.equal(focusCalls, 1);
  assert.equal(view.composerFocused, true);
  assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);

  // Reset to compact; focusin on textarea expands
  view.composerFocused = false;
  view.syncComposerCompactState();
  assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);
  bubbleEvent(view.textareaEl, 'focusin');
  assert.equal(view.composerFocused, true);
  assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);

  // Reset to compact; adding a pending image auto-expands even while unfocused
  view.composerFocused = false;
  view.syncComposerCompactState();
  assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);
  view.addPendingImage(new TFile('Attachments/a.webp'));
  assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);
});

test('expanded empty composer stays expanded when using plus menu and file picker, then collapses cleanly', async () => {
  const prevSetTimeout = runtimeWindow.setTimeout;
  const prevClearTimeout = runtimeWindow.clearTimeout;
  const prevAddEvent = ownerDocument.addEventListener;
  const prevRemoveEvent = ownerDocument.removeEventListener;
  const prevActiveElement = ownerDocument.activeElement;
  let nextTimerId = 1;
  const timers = new Map();
  const docListeners = new Map();
  runtimeWindow.setTimeout = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, { fn, delay });
    return id;
  };
  runtimeWindow.clearTimeout = id => { timers.delete(id); };
  ownerDocument.addEventListener = (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  };
  ownerDocument.removeEventListener = (type, fn) => {
    const list = docListeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx !== -1) list.splice(idx, 1);
  };
  const flushTimers = (maxDelay = Infinity) => {
    while (true) {
      const due = Array.from(timers.entries()).filter(([, item]) => item.delay <= maxDelay);
      if (due.length === 0) break;
      const [id, item] = due[0];
      timers.delete(id);
      item.fn();
    }
  };
  const fireDocEvent = (type, target) => {
    const event = {
      type,
      target,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
    };
    for (const fn of (docListeners.get(type) || [])) {
      fn(event);
      if (event.stopped) break;
    }
    return event;
  };
  const bubbleEvent = (target, type) => {
    const event = {
      type,
      target,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
    };
    let curr = target;
    while (curr) {
      curr.dispatchEvent(event);
      if (event.stopped) break;
      curr = curr.parentElement;
    }
    return event;
  };

  try {
    const { view, root } = composer({ language: 'zh' });
    view.registerDomEvent = (el, type, fn) => el.addEventListener(type, fn);
    let focusCalls = 0;
    view.focusComposer = () => {
      focusCalls++;
      view.composerFocused = true;
      ownerDocument.activeElement = view.textareaEl;
      view.syncComposerCompactState();
    };
    view.setupComposerCompactListeners();
    view.syncComposerCompactState();

    const plusBtn = view.inputCardEl.querySelector('.jp-capture-plus-btn');
    const fileInput = root.querySelectorAll('.jp-capture-image-input')[0];
    assert.ok(plusBtn && fileInput);
    let fileClicks = 0;
    fileInput.click = () => { fileClicks++; bubbleEvent(fileInput, 'click'); };

    // Expand empty composer by focusing textarea
    view.focusComposer();
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);
    const initialFocusCalls = focusCalls;

    // 1. Desktop mousedown on plusBtn calls preventDefault() so textarea keeps focus
    const downEvent = bubbleEvent(plusBtn, 'mousedown');
    assert.equal(downEvent.defaultPrevented, true);

    // 2. Mobile timing: pointerdown -> activeElement becomes null -> focusout -> 0ms timer
    const ptrEvent = bubbleEvent(plusBtn, 'pointerdown');
    assert.equal(ptrEvent.defaultPrevented, false);
    ownerDocument.activeElement = null;
    bubbleEvent(view.textareaEl, 'focusout');
    flushTimers(0);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);

    // Open plus menu and let 400ms pointer guard fire; activePlusMenu keeps composer expanded
    Menu.latest = undefined;
    bubbleEvent(plusBtn, 'click');
    assert.ok(Menu.latest);
    flushTimers(400);
    bubbleEvent(view.textareaEl, 'focusout');
    flushTimers(0);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);

    // 3. Picking "上传图片或文件" keeps expanded while picker is open; outside pointerdown collapses after cancel
    await Menu.latest.choose(t('capture.uploadImageOrFile'));
    assert.equal(fileClicks, 1);
    flushTimers(0);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);

    const outsideEl = root.createDiv();
    fireDocEvent('pointerdown', outsideEl);
    flushTimers(0);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);

    // 4. Closing plus menu without picking: collapses when activeElement is outside
    view.focusComposer();
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);
    Menu.latest = undefined;
    bubbleEvent(plusBtn, 'click');
    ownerDocument.activeElement = null;
    Menu.latest.hideCallback();
    flushTimers(0);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);

    // Closing plus menu while activeElement remains in textarea keeps composer expanded
    view.focusComposer();
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);
    Menu.latest = undefined;
    bubbleEvent(plusBtn, 'click');
    ownerDocument.activeElement = view.textareaEl;
    Menu.latest.hideCallback();
    flushTimers(0);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);

    // 5. Collapsed state still opens menu and triggers fileInput without focusing or expanding
    ownerDocument.activeElement = null;
    view.composerFocused = false;
    view.syncComposerCompactState();
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);
    const focusBeforeCollapsed = focusCalls;
    assert.ok(focusBeforeCollapsed >= initialFocusCalls);
    Menu.latest = undefined;
    bubbleEvent(plusBtn, 'click');
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);
    await Menu.latest.choose(t('capture.uploadImageOrFile'));
    assert.equal(fileClicks, 2);
    assert.equal(focusCalls, focusBeforeCollapsed);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);

    // 6. geoBtnEl loading state keeps composer expanded while unfocused & empty
    const geoBtn = new Element('button');
    view.geoBtnEl = geoBtn;
    geoBtn.addClass('is-loading');
    view.syncComposerCompactState();
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);
    geoBtn.removeClass('is-loading');
    view.syncComposerCompactState();
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);
  } finally {
    runtimeWindow.setTimeout = prevSetTimeout;
    runtimeWindow.clearTimeout = prevClearTimeout;
    ownerDocument.addEventListener = prevAddEvent;
    ownerDocument.removeEventListener = prevRemoveEvent;
    ownerDocument.activeElement = prevActiveElement;
  }
});

test('merged upload menu disabled boundaries and mixed file routing', async () => {
  const { view, root } = composer({ language: 'zh' });
  const plusBtn = view.inputCardEl.querySelector('.jp-capture-plus-btn');
  const fileInput = root.querySelectorAll('.jp-capture-image-input')[0];
  assert.ok(plusBtn && fileInput);

  const openMenu = () => {
    Menu.latest = undefined;
    plusBtn.dispatchEvent({ type: 'click', target: plusBtn, preventDefault() {}, stopPropagation() {} });
    assert.ok(Menu.latest);
    return Menu.latest.items;
  };

  // Pending audio disables upload
  view.pendingAudio = [{ file: new TFile('Attachments/a.m4a'), duration: '00:05' }];
  let items = openMenu();
  assert.equal(items[0].title, t('capture.uploadImageOrFile'));
  assert.equal(items[0].disabled, true);
  assert.equal(items[1].disabled, true);
  view.pendingAudio = [];

  // Only images maxed out (9) -> upload stays enabled so files can still be added
  view.pendingImages = Array.from({ length: 9 }, (_, i) => new TFile(`Attachments/img-${i}.webp`));
  view.pendingFiles = [];
  items = openMenu();
  assert.equal(items[0].disabled, false);
  assert.equal(items[1].disabled, true);

  // Only files maxed out (9) -> upload stays enabled so images can still be added
  view.pendingImages = [];
  view.pendingFiles = Array.from({ length: 9 }, (_, i) => new TFile(`Attachments/doc-${i}.pdf`));
  items = openMenu();
  assert.equal(items[0].disabled, false);
  assert.equal(items[1].disabled, true);

  // Both images and files maxed out (9 each) -> upload is disabled
  view.pendingImages = Array.from({ length: 9 }, (_, i) => new TFile(`Attachments/img-${i}.webp`));
  view.pendingFiles = Array.from({ length: 9 }, (_, i) => new TFile(`Attachments/doc-${i}.pdf`));
  items = openMenu();
  assert.equal(items[0].disabled, true);
  assert.equal(items[1].disabled, true);
  view.pendingImages = [];
  view.pendingFiles = [];

  // Mixed selection routes images to addImageFiles and non-images to addFiles, clears value and pending flag
  const routedImages = [];
  const routedFiles = [];
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  view.addImageFiles = async files => { routedImages.push(...files); };
  view.addFiles = async files => { routedFiles.push(...files); resolveDone(); };
  const pngFile = { name: 'photo.png', type: 'image/png' };
  const pdfFile = { name: 'report.pdf', type: 'application/pdf' };
  view.composerFilePickerPending = true;
  fileInput.value = 'C:\\fakepath\\photo.png';
  fileInput.files = [pngFile, pdfFile];
  fileInput.dispatchEvent({ type: 'change', target: fileInput });
  await done;
  assert.equal(view.composerFilePickerPending, false);
  assert.equal(fileInput.value, '');
  assert.deepEqual(routedImages, [pngFile]);
  assert.deepEqual(routedFiles, [pdfFile]);
});

test('normal mode submit and edit save collapse composer and blur input without disturbing outside focus', async () => {
  const prevActiveElement = ownerDocument.activeElement;
  try {
    // 1. New memo submit collapses composer and blurs textarea
    {
      const { view } = composer();
      readyToWrite(view);
      view.textareaEl.focus();
      view.composerFocused = true;
      view.syncComposerCompactState();
      assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);
      view.plugin.writeJournalEntry = async () => true;
      await view.handleSubmit();
      assert.equal(view.textareaEl.value, '');
      assert.equal(focused, null);
      assert.equal(ownerDocument.activeElement, null);
      assert.equal(view.composerFocused, false);
      assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);
    }

    // 2. Edit save collapses composer and blurs textarea
    {
      const { view } = composer();
      readyToWrite(view);
      view.editingEntry = { day: {}, entry: { text: 'Old' } };
      view.updateEditedEntry = async () => true;
      view.textareaEl.focus();
      view.composerFocused = true;
      view.syncComposerCompactState();
      assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);
      await view.handleSubmit();
      assert.equal(view.textareaEl.value, '');
      assert.equal(focused, null);
      assert.equal(ownerDocument.activeElement, null);
      assert.equal(view.composerFocused, false);
      assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);
    }

    // 3. Failed submit keeps draft, focus, and expanded card
    {
      const { view } = composer();
      readyToWrite(view);
      view.textareaEl.focus();
      view.composerFocused = true;
      view.syncComposerCompactState();
      view.plugin.writeJournalEntry = async () => false;
      await view.handleSubmit();
      assert.equal(view.textareaEl.value, 'A memo');
      assert.equal(focused, view.textareaEl);
      assert.equal(ownerDocument.activeElement, view.textareaEl);
      assert.equal(view.composerFocused, true);
      assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);
    }

    // 4. Focus already moved outside while write was pending: composer collapses without blurring outside element
    {
      const { view } = composer();
      readyToWrite(view);
      const outside = new Element();
      outside.focus();
      view.composerFocused = true;
      view.syncComposerCompactState();
      view.plugin.writeJournalEntry = async () => true;
      await view.handleSubmit();
      assert.equal(view.textareaEl.value, '');
      assert.equal(focused, outside);
      assert.equal(ownerDocument.activeElement, outside);
      assert.equal(view.composerFocused, false);
      assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), true);
    }
  } finally {
    ownerDocument.activeElement = prevActiveElement;
  }
});

test('memo bubble headings use restrained body-colored scale and compact margins without important declarations', () => {
  const rawCss = require('node:fs').readFileSync(path.join(root, 'styles.css'), 'utf8');
  const rules = [...rawCss.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(([, sel, body]) => ({ sel: sel.replace(/\s+/g, ' ').trim(), body }));
  const b = '.jp-timeline-bubble.jp-timeline-bubble.jp-timeline-bubble';
  const findRule = sel => {
    const found = rules.find(r => r.sel === sel);
    assert.ok(found, sel);
    return found.body;
  };
  const baseBody = findRule(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map(t => `${b} ${t}`).join(', '));
  for (const decl of ['margin: 0;', 'color: var(--text-normal);', 'border: none;', 'background: transparent;', 'font-weight: 600;']) {
    assert.ok(baseBody.includes(decl), decl);
  }
  const h1Body = findRule(`${b} h1`);
  assert.ok(h1Body.includes('font-size: 1.18em;'));
  assert.ok(h1Body.includes('font-weight: 700;'));
  assert.ok(findRule(`${b} h2`).includes('font-size: 1.11em;'));
  assert.ok(findRule(`${b} h3`).includes('font-size: 1.04em;'));
  assert.ok(findRule(['h4', 'h5', 'h6'].map(t => `${b} ${t}`).join(', ')).includes('font-size: 1em;'));
  assert.ok(findRule(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map(t => `${b} ${t}:not(:first-child)`).join(', ')).includes('margin-top: 0.75em;'));
  assert.ok(findRule(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map(t => `${b} ${t}:not(:last-child)`).join(', ')).includes('margin-bottom: 0.35em;'));
});

test('redundant success toasts are suppressed while Zen, backdated, and error notices remain', async () => {
  const moment = require('moment');
  const fs = require('node:fs');
  setLanguage('zh');
  const stripLeadingIcon = text => text.replace(/^[^\p{L}\p{N}]+/u, '').trim();

  // Normal same-day submit stays silent
  {
    const { view } = composer();
    readyToWrite(view);
    view.plugin.writeJournalEntry = async () => true;
    notices.length = 0;
    await view.handleSubmit();
    assert.deepEqual(notices, []);
  }

  // Zen mode same-day submit keeps "recorded" notice
  {
    const { view } = composer();
    readyToWrite(view);
    view.applyZenMode(true);
    view.plugin.writeJournalEntry = async () => true;
    notices.length = 0;
    await view.handleSubmit();
    assert.equal(notices.length, 1);
    assert.ok(notices[0].includes(stripLeadingIcon(t('notice.recorded'))));
  }

  // Backdated submit keeps target-date notice
  {
    const { view } = composer();
    readyToWrite(view);
    const target = moment().subtract(2, 'days');
    view.pendingCaptureOverride = { date: target, time: '08:42' };
    view.fullRebuild = async () => {};
    view.plugin.writeJournalEntry = async () => true;
    notices.length = 0;
    await view.handleSubmit();
    assert.equal(notices.length, 1);
    assert.ok(notices[0].includes(target.format('YYYY-MM-DD')));
  }

  // Edit save stays silent
  {
    const { view } = composer();
    readyToWrite(view);
    view.editingEntry = { day: { date: moment(), filePath: 'Daily/today.md' }, entry: { lineIndex: 0, timestamp: '10:00', text: 'old' } };
    view.updateEditedEntry = async () => true;
    notices.length = 0;
    await view.handleSubmit();
    assert.deepEqual(notices, []);
  }

  // executeDelete: normal deletions stay silent, audio issues keep notices
  {
    const originalVault = runtimeWindow.app.vault;
    const originalFileManager = runtimeWindow.app.fileManager;
    try {
      const noteFile = new TFile('Daily/2026-12-30.md');
      const audio1 = new TFile('Audio/a1.webm');
      const audio2 = new TFile('Audio/a2.webm');
      const setupDeleteView = (filesByPath, trashImpl) => {
        const { view } = composer();
        view.app = {
          vault: {
            getAbstractFileByPath: p => filesByPath.get(p) || null,
            read: async () => '## Memo\n- 10:00 hello ![[Audio/a1.webm]] ![[Audio/a2.webm]]\n',
            modify: async () => {},
          },
          fileManager: { trashFile: trashImpl },
        };
        return view;
      };
      const day = { date: moment('2026-12-30'), filePath: noteFile.path };
      const entry = { lineIndex: 0, timestamp: '10:00', text: 'hello ![[Audio/a1.webm]] ![[Audio/a2.webm]]' };

      // memo only -> silent
      notices.length = 0;
      await setupDeleteView(new Map([[noteFile.path, noteFile]]), async () => {}).executeDelete(day, entry, 'memo', []);
      assert.deepEqual(notices, []);

      // memo+audio all trashed -> silent
      notices.length = 0;
      await setupDeleteView(new Map([[noteFile.path, noteFile], [audio1.path, audio1], [audio2.path, audio2]]), async () => {})
        .executeDelete(day, entry, 'memo+audio', [audio1.path, audio2.path]);
      assert.deepEqual(notices, []);

      // audio-only all trashed -> silent
      notices.length = 0;
      await setupDeleteView(new Map([[noteFile.path, noteFile], [audio1.path, audio1], [audio2.path, audio2]]), async () => {})
        .executeDelete(day, entry, 'audio-only', [audio1.path, audio2.path]);
      assert.deepEqual(notices, []);

      // memo+audio missing -> notice
      notices.length = 0;
      await setupDeleteView(new Map([[noteFile.path, noteFile]]), async () => {})
        .executeDelete(day, entry, 'memo+audio', [audio1.path]);
      assert.equal(notices.length, 1);
      assert.ok(notices[0].includes(stripLeadingIcon(t('notice.memoDeletedAudioMissing'))));

      // memo+audio partial -> notice
      notices.length = 0;
      await setupDeleteView(new Map([[noteFile.path, noteFile], [audio1.path, audio1], [audio2.path, audio2]]), async f => {
        if (f === audio2) throw new Error('trash failed');
      }).executeDelete(day, entry, 'memo+audio', [audio1.path, audio2.path]);
      assert.equal(notices.length, 1);
      assert.ok(notices[0].includes(stripLeadingIcon(t('notice.memoDeletedAudioPartial', { trashed: '1', total: '2' }))));

      // audio-only missing -> notice
      notices.length = 0;
      await setupDeleteView(new Map([[noteFile.path, noteFile]]), async () => {})
        .executeDelete(day, entry, 'audio-only', [audio1.path]);
      assert.equal(notices.length, 1);
      assert.ok(notices[0].includes(stripLeadingIcon(t('notice.audioLinkRemovedMissing'))));

      // audio-only partial -> notice
      notices.length = 0;
      await setupDeleteView(new Map([[noteFile.path, noteFile], [audio1.path, audio1], [audio2.path, audio2]]), async f => {
        if (f === audio2) throw new Error('trash failed');
      }).executeDelete(day, entry, 'audio-only', [audio1.path, audio2.path]);
      assert.equal(notices.length, 1);
      assert.ok(notices[0].includes(stripLeadingIcon(t('notice.audioLinkRemovedPartial', { trashed: '1', total: '2' }))));
    } finally {
      runtimeWindow.app.vault = originalVault;
      runtimeWindow.app.fileManager = originalFileManager;
    }
  }

  // ImagePreviewModal.saveCurrentImage: silent on success, keeps failure notice
  {
    const { ImagePreviewModal } = loaded.exports;
    const prevCreateObjectURL = URL.createObjectURL;
    const prevRevokeObjectURL = URL.revokeObjectURL;
    const prevCreateEl = sandboxContext.createEl;
    const prevActiveDoc = sandboxContext.activeDocument;
    try {
      const dummyAnchor = { href: '', download: '', click() {}, remove() {} };
      URL.createObjectURL = () => 'blob:mock-save';
      URL.revokeObjectURL = () => {};
      sandboxContext.createEl = () => dummyAnchor;
      sandboxContext.activeDocument = { body: { appendChild() {} } };

      const modal = new ImagePreviewModal({}, 'blob:test');
      modal.currentBlob = async () => new Blob(['png']);
      notices.length = 0;
      await modal.saveCurrentImage();
      assert.deepEqual(notices, []);

      modal.currentBlob = async () => { throw new Error('SAVE_BOOM_901'); };
      notices.length = 0;
      await modal.saveCurrentImage();
      assert.equal(notices.length, 1);
      assert.ok(notices[0].includes('SAVE_BOOM_901'));
    } finally {
      URL.createObjectURL = prevCreateObjectURL;
      URL.revokeObjectURL = prevRevokeObjectURL;
      sandboxContext.createEl = prevCreateEl;
      sandboxContext.activeDocument = prevActiveDoc;
    }
  }

  // share-card-modal.ts: no duplicate copy/save success toasts; inline copied feedback & failure notices remain
  {
    const shareModalSrc = fs.readFileSync(path.join(root, 'src/share-card-modal.ts'), 'utf8');
    assert.ok(!shareModalSrc.includes("notice(t('notice.imageCopied'))"));
    assert.ok(!shareModalSrc.includes("notice(t('notice.imageSaved'))"));
    assert.ok(shareModalSrc.includes("this.copyBtnLabel.setText(t('shareCard.copied'))"));
    assert.ok(shareModalSrc.includes("notice(t('notice.imageCopyFailed'"));
    assert.ok(shareModalSrc.includes("notice(t('notice.imageSaveFailed'"));
  }
});

test('thread detail footer supports inline new follow-up composer and link-existing modal', async () => {
  const moment = require('moment');
  const stub = obsidian.moment;
  obsidian.moment = moment;
  const originalInternalPlugins = runtimeWindow.app.internalPlugins;
  const originalVault = runtimeWindow.app.vault;
  const originalWindowMoment = runtimeWindow.moment;
  const { ThreadLinkExistingModal } = loaded.exports;
  try {
    setup({ language: 'zh' });
    const earlierFile = new TFile('Daily/2026-02-10.md');
    const rootFile = new TFile('Daily/2026-03-01.md');
    const followFile = new TFile('Daily/2026-06-15.md');
    const otherRootFile = new TFile('Daily/2026-04-01.md');
    const otherFollowFile = new TFile('Daily/2026-04-02.md');
    const exifDayFile = new TFile('Daily/2026-05-01.md');
    const todayFile = new TFile(`Daily/${moment().format('YYYY-MM-DD')}.md`);
    const files = [earlierFile, rootFile, followFile, otherRootFile, otherFollowFile, exifDayFile, todayFile];
    const contents = new Map([
      [earlierFile.path, '## Memo\n- 08:30 Earlier Zune hint ^user-keep\n'],
      [rootFile.path, '## Memo\n- 09:00 Root idea ^sm-abc123\n'],
      [followFile.path, '## Memo\n- 18:00 Follow-up thought [[2026-03-01#^sm-abc123|↩]]\n'],
      [otherRootFile.path, '## Memo\n- 10:00 Other root ^sm-oth001\n'],
      [otherFollowFile.path, '## Memo\n- 11:00 Other follow [[2026-04-01#^sm-oth001|↩]]\n'],
      [exifDayFile.path, '## Memo\n- 15:29 Later time\n- 12:57 Earlier EXIF time\n'],
      [todayFile.path, '## Memo\n'],
    ]);
    setupDailyNotesMock(files, moment);

    const view = Object.create(JournalCaptureView.prototype);
    const root = new Element();
    view.buildTabBar(root);
    view.capturePaneEl = new Element();
    view.statsPaneEl = new Element();
    view.inputCardEl = view.capturePaneEl.createDiv({ cls: 'jp-capture-card' });
    view.topPillRowEl = view.inputCardEl.createDiv({ cls: 'jp-capture-top-pill-row' });
    view.followUpPillEl = view.topPillRowEl.createDiv({ cls: 'jp-capture-time-pill jp-followup-pill jp-location-pill--hidden' });
    view.textareaEl = view.inputCardEl.createEl('textarea');
    view.submitBtn = view.inputCardEl.createEl('button');
    view.zenBtn = view.inputCardEl.createEl('button');
    view.timelineEl = new Element();
    view.timelineScrollEl = new Element();
    view.sentinelEl = new Element('div', { cls: 'jp-timeline-sentinel' });
    view.days = [];
    view.mountedEntryHeads = new Set();
    view.currentTab = 'capture';
    view.activeThreadKey = null;
    view.draftThreadSource = null;
    view.pendingThreadFocusComposer = false;
    view.pendingThreadHighlight = null;
    view.stashedHomeComposer = null;
    view.threadReturnState = null;
    view.threadIndex = null;
    view.threadLoadPromise = null;
    view.pendingFollowUp = null;
    view.pendingImages = [];
    view.processingImages = [];
    view.pendingAudio = [];
    view.pendingFiles = [];
    view.pendingCaptureOverride = null;
    view.pendingLocation = null;
    view.pendingMetadataHint = null;
    view.lastAppliedMetadata = null;
    view.editingEntry = null;
    view.composerSessionVersion = 0;
    view.recordingBusy = false;
    view.inputComposing = false;
    view.isSubmitting = false;
    view.zenMode = false;
    let fullRebuildCalls = 0;
    view.fullRebuild = async () => { fullRebuildCalls++; };
    view.renderEntryBody = async (text, bubble) => { bubble.setText(text); };
    for (const method of [
      'applyImageGrid', 'attachImagePreviews', 'renderFileEmbedCards', 'attachTagClickHandlers',
      'registerEntryMenu', 'setCardHovered', 'syncComposerCompactState', 'focusComposer',
      'clearProcessingImages', 'clearSavedDraft', 'renderAttachmentList', 'renderCaptureTimePill',
      'renderLocationPill', 'renderMetadataHintPill', 'autoResizeTextarea', 'refreshSubmitState',
      'collapseComposerAfterSubmit', 'rememberUsedTags',
    ]) view[method] = () => {};
    view.plugin = {
      settings: { ...DEFAULT_SETTINGS },
      writeJournalEntry: async (payload, stamp) => {
        const current = contents.get(todayFile.path);
        contents.set(todayFile.path, `${current}- ${stamp} ${payload}\n`);
        return true;
      },
    };
    view.app = {
      vault: {
        getAbstractFileByPath: p => files.find(f => f.path === p) || null,
        cachedRead: async f => contents.get(f.path),
        read: async f => contents.get(f.path),
        modify: async (f, next) => { contents.set(f.path, next); },
      },
      metadataCache: {
        getFirstLinkpathDest: linkText => files.find(f => f.basename === linkText) || null,
        fileToLinktext: f => f.basename,
      },
    };

    await view.loadThreadIndex();
    const threadKey = `${rootFile.path}#sm-abc123`;
    let placeholderSyncedWhileMounted = false;
    view.capturePlaceholder = {
      sync() {
        placeholderSyncedWhileMounted = view.timelineEl.contains(view.inputCardEl);
      },
    };
    view.openThreadView(threadKey);
    assert.equal(placeholderSyncedWhileMounted, true);

    const footerBtns = view.timelineEl.querySelectorAll('.jp-thread-footer-btn');
    assert.equal(footerBtns.length, 1);
    assert.equal(footerBtns[0].textContent, t('thread.linkExisting'));
    assert.equal(footerBtns[0].getAttribute('title'), undefined);

    // Bottom composer is directly mounted below the last card and Zen button is hidden
    assert.equal(view.inputCardEl.hidden, false);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--in-thread'), true);
    assert.ok(view.timelineEl.querySelector('.jp-thread-composer-slot').contains(view.inputCardEl));
    assert.equal(view.zenBtn.hidden, true);
    assert.ok(view.pendingFollowUp);
    assert.equal(view.pendingFollowUp.existingBlockId, 'sm-abc123');

    // Submit directly inside thread view without fullRebuild; composer stays mounted at bottom
    view.textareaEl.value = 'Fresh inline follow-up';
    await view.handleSubmit();
    assert.equal(fullRebuildCalls, 0);
    assert.equal(view.activeThreadKey, threadKey);
    assert.equal(view.inputCardEl.hidden, false);
    assert.ok(view.timelineEl.querySelector('.jp-thread-composer-slot').contains(view.inputCardEl));
    assert.equal(view.zenBtn.hidden, true);
    assert.deepEqual(
      view.timelineEl.querySelectorAll('.jp-timeline-bubble').map(b => b.textContent),
      ['Root idea', 'Follow-up thought', 'Fresh inline follow-up'],
    );
    assert.match(contents.get(todayFile.path), /Fresh inline follow-up \[\[2026-03-01#\^sm-abc123\|↩\]\]/);

    // Collect candidates: already-linked entries marked disabled; lone block ID stays selectable
    const candidates = await view.collectThreadLinkCandidates();
    const byText = snippet => candidates.find(c => c.previewText.includes(snippet));
    assert.equal(byText('Root idea').isAlreadyLinked, true);
    assert.equal(byText('Follow-up thought').isAlreadyLinked, true);
    assert.equal(byText('Other root').isAlreadyLinked, true);
    assert.equal(byText('Other follow').isAlreadyLinked, true);
    assert.equal(byText('Earlier Zune hint').isAlreadyLinked, false);
    const sameDayCandidates = candidates.filter(c => c.dateKey === '2026-05-01');
    assert.equal(sameDayCandidates.map(c => c.timestamp).join(','), '15:29,12:57');

    // CSS guard: vertical modal list items must never shrink or inherit nowrap button styles,
    // and centered vertical connector lines must connect thread cards to the bottom composer.
    const css = assertionCss(path.join(__dirname, '../styles.css'));
    const itemRule = css.match(/\.jp-thread-link-item\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(itemRule, /flex\s*:\s*0\s+0\s+auto\s*;/);
    assert.match(itemRule, /white-space\s*:\s*normal\s*;/);
    const connectorRule = css.match(/\.jp-timeline--feed \.jp-thread-timeline \.jp-timeline-entry:not\(\.jp-timeline-entry--header\)::after\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(connectorRule, /left\s*:\s*50%\s*;/);
    assert.match(connectorRule, /width\s*:\s*2px\s*;/);

    // Modal renders disabled badge, ignores clicks on disabled items, filters, and invokes onSelect
    let selectedCandidate = null;
    const modal = new ThreadLinkExistingModal({}, {
      loadCandidates: async () => candidates,
      onSelect: async (cand) => {
        selectedCandidate = cand;
        return view.linkExistingEntryToThread(view.threadIndex.threads.get(threadKey), cand);
      },
    });
    modal.open();
    await new Promise(resolve => setTimeout(resolve, 0));

    const modalItems = modal.contentEl.querySelectorAll('.jp-thread-link-item');
    const disabledItem = modalItems.find(el => el.textContent.includes('Other root'));
    assert.ok(disabledItem);
    assert.equal(disabledItem.tagName, 'div');
    assert.equal(disabledItem.hasClass('jp-thread-link-item--disabled'), true);
    assert.equal(disabledItem.getAttribute('role'), 'button');
    assert.equal(disabledItem.getAttribute('aria-disabled'), 'true');
    assert.equal(disabledItem.getAttribute('tabindex'), undefined);
    assert.ok(disabledItem.querySelector('.jp-thread-linked-badge'));
    const enabledItem = modalItems.find(el => el.textContent.includes('Earlier Zune hint'));
    assert.ok(enabledItem);
    assert.equal(enabledItem.tagName, 'div');
    assert.equal(enabledItem.getAttribute('role'), 'button');
    assert.equal(enabledItem.getAttribute('tabindex'), '0');
    await disabledItem.click();
    assert.equal(selectedCandidate, null);

    // Filter live
    const prevSetTimeout = runtimeWindow.setTimeout;
    const prevClearTimeout = runtimeWindow.clearTimeout;
    const timers = new Map();
    let nextTimerId = 1;
    try {
      runtimeWindow.setTimeout = (fn) => {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      };
      runtimeWindow.clearTimeout = (id) => { timers.delete(id); };

      const searchInput = modal.contentEl.querySelector('.jp-thread-link-search-input');
      searchInput.value = 'Zune';
      searchInput.dispatchEvent({ type: 'input' });
      assert.equal(timers.size, 1);
      for (const fn of [...timers.values()]) fn();
      timers.clear();

      const filteredItems = modal.contentEl.querySelectorAll('.jp-thread-link-item');
      assert.equal(filteredItems.length, 1);
      assert.ok(filteredItems[0].textContent.includes('Earlier Zune hint'));
      await filteredItems[0].click();
      await new Promise(resolve => setTimeout(resolve, 0));
    } finally {
      runtimeWindow.setTimeout = prevSetTimeout;
      runtimeWindow.clearTimeout = prevClearTimeout;
    }

    // Verify backlink written BEFORE existing ^user-keep and chronological re-render with single latest dot
    assert.equal(
      contents.get(earlierFile.path),
      '## Memo\n- 08:30 Earlier Zune hint [[2026-03-01#^sm-abc123|↩]] ^user-keep\n',
    );
    assert.deepEqual(
      view.timelineEl.querySelectorAll('.jp-timeline-bubble').map(b => b.textContent),
      ['Earlier Zune hint', 'Root idea', 'Follow-up thought', 'Fresh inline follow-up'],
    );
    assert.equal(view.timelineEl.querySelectorAll('.jp-timeline-dot--latest').length, 1);
    assert.equal(modal.opened, false);

    // Draft-thread mode can directly link two standalone memos on the same day
    await view.closeThreadView();
    const exifDay = { date: moment('2026-05-01'), el: new Element(), scope: { register() {} }, filePath: exifDayFile.path };
    const draftRootEntry = { timestamp: '15:29', text: 'Later time', lineIndex: 0 };
    await view.startFollowUp(exifDay, draftRootEntry);
    assert.ok(view.draftThreadSource);
    const draftCandidates = await view.collectThreadLinkCandidates();
    const sameDayDraftRoot = draftCandidates.find(c => c.dateKey === '2026-05-01' && c.timestamp === '15:29');
    const sameDaySecond = draftCandidates.find(c => c.dateKey === '2026-05-01' && c.timestamp === '12:57');
    assert.equal(sameDayDraftRoot.isAlreadyLinked, true);
    assert.equal(sameDaySecond.isAlreadyLinked, false);
    const linked = await view.linkExistingEntryToThread(null, sameDaySecond);
    assert.equal(linked, true);
    assert.equal(view.draftThreadSource, null);
    assert.ok(view.activeThreadKey && view.activeThreadKey.startsWith(`${exifDayFile.path}#sm-`));
    const draftBlockId = view.activeThreadKey.split('#')[1];
    assert.equal(
      contents.get(exifDayFile.path),
      `## Memo\n- 15:29 Later time ^${draftBlockId}\n- 12:57 Earlier EXIF time [[2026-05-01#^${draftBlockId}|↩]]\n`,
    );
    assert.deepEqual(
      view.timelineEl.querySelectorAll('.jp-timeline-bubble').map(b => b.textContent),
      ['Earlier EXIF time', 'Later time'],
    );
  } finally {
    obsidian.moment = stub;
    runtimeWindow.app.internalPlugins = originalInternalPlugins;
    runtimeWindow.app.vault = originalVault;
    runtimeWindow.moment = originalWindowMoment;
  }
});

test('mention popup supports .canvas, .base, and Koda-gated .remix with type badges, open non-md tab priority, and tab reuse', () => {
  const { view } = composer();
  const files = [
    { path: 'Notes/周报.md', name: '周报.md', basename: '周报', extension: 'md', stat: { mtime: 500 } },
    { path: 'Maps/梳理.canvas', name: '梳理.canvas', basename: '梳理', extension: 'canvas', stat: { mtime: 200 } },
    { path: 'Tables/清单.base', name: '清单.base', basename: '清单', extension: 'base', stat: { mtime: 100 } },
    { path: '2-Areas/原型页.remix', name: '原型页.remix', basename: '原型页', extension: 'remix', stat: { mtime: 50 } },
    { path: 'Assets/photo.webp', name: 'photo.webp', basename: 'photo', extension: 'webp', stat: { mtime: 999 } },
    { path: 'Docs/spec.pdf', name: 'spec.pdf', basename: 'spec', extension: 'pdf', stat: { mtime: 888 } },
  ];
  const canvasLeaf = {
    view: { file: files[1] },
    getViewState: () => ({ type: 'canvas', state: { file: files[1].path } }),
  };
  const remixLeaf = {
    view: { file: files[3] },
    getViewState: () => ({ type: 'koda-remix-file', state: { file: files[3].path } }),
  };
  const activated = [];
  const openedLinks = [];
  view.app.vault.getFiles = () => files;
  view.app.vault.getMarkdownFiles = () => [files[0]];
  view.app.workspace = {
    iterateAllLeaves: cb => [canvasLeaf, remixLeaf].forEach(cb),
    getLeavesOfType: () => [],
    setActiveLeaf: (leaf, opts) => activated.push([leaf, opts]),
    openLinkText: (href, sourcePath, newLeaf) => openedLinks.push([href, sourcePath, newLeaf]),
  };
  view.app.metadataCache = {
    getFirstLinkpathDest: href => files.find(f => f.path === href || f.name === href) || null,
    fileToLinktext: f => (f.extension === 'md' ? f.basename : f.path),
  };
  view.positionSuggestPopup = () => {};
  view.scrollSuggestItemIntoView = () => {};

  // Without Koda enabled, .remix is hidden and only md/canvas/base appear (with open canvas lifted first).
  view.app.plugins = { enabledPlugins: new Set() };
  view.mentionCache = null;
  view.textareaEl.value = '@';
  view.textareaEl.setSelectionRange(1, 1);
  view.updateMentionSuggestions();
  assert.deepEqual(
    plain(view.mentionSuggestMatches.map(f => f.path)),
    ['Maps/梳理.canvas', 'Notes/周报.md', 'Tables/清单.base'],
  );

  // With Koda enabled, .remix appears, type-name search works, and right-side badges have no tooltip.
  view.app.plugins = { enabledPlugins: new Set(['koda']) };
  view.textareaEl.value = '@remix';
  view.textareaEl.setSelectionRange(6, 6);
  view.updateMentionSuggestions();
  assert.deepEqual(plain(view.mentionSuggestMatches.map(f => f.path)), ['2-Areas/原型页.remix']);
  const remixItem = view.mentionSuggestEl.children[0];
  assert.equal(remixItem.children[0].icon, 'layout-template');
  assert.equal(remixItem.children[1].textContent, '原型页');
  assert.equal(remixItem.children[2].textContent, 'Remix');
  assert.ok(remixItem.children[2].classes.has('jp-mention-suggest-badge'));
  assert.equal(remixItem.children[2].getAttribute('title'), undefined);

  // Canvas type search and badge.
  view.textareaEl.value = '@canvas';
  view.textareaEl.setSelectionRange(7, 7);
  view.updateMentionSuggestions();
  assert.deepEqual(plain(view.mentionSuggestMatches.map(f => f.path)), ['Maps/梳理.canvas']);
  assert.equal(view.mentionSuggestEl.children[0].children[0].icon, 'layout-dashboard');
  assert.equal(view.mentionSuggestEl.children[0].children[2].textContent, 'Canvas');

  // openInternalLink reuses open non-md tabs, but delegates anchors and Cmd/Ctrl new-leaf clicks.
  view.openInternalLink('Maps/梳理.canvas', false);
  view.openInternalLink('2-Areas/原型页.remix', false);
  view.openInternalLink('2-Areas/原型页.remix#首页', false);
  view.openInternalLink('Maps/梳理.canvas', true);
  assert.deepEqual(activated.map(([leaf]) => leaf), [canvasLeaf, remixLeaf]);
  assert.deepEqual(openedLinks, [
    ['2-Areas/原型页.remix#首页', '', false],
    ['Maps/梳理.canvas', '', true],
  ]);
});

})().catch(error => { console.error(error); process.exitCode = 1; });
