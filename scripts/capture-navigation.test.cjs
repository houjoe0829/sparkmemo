// Run with node --test scripts/capture-navigation.test.cjs. No vault writes or live UI.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const Module = require('node:module');
const path = require('node:path');
const moment = require('moment');

class Element {
  constructor(options = {}) { this.children = []; this.text = options.text || ''; this.cls = options.cls || ''; this.attrs = options.attr || {}; this.events = {}; }
  createDiv(options) { return this.appendChild(new Element(options)); }
  createEl(tag, options) { return this.createDiv(options); }
  createSpan(options) { return this.createDiv(options); }
  appendChild(child) { this.children.push(child); return child; }
  empty() { this.children = []; }
  addEventListener(event, callback) { this.events[event] = callback; }
  toggleClass() {}
  get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
  descendants() { return this.children.flatMap(child => [child, ...child.descendants()]); }
}
const filename = path.resolve(__dirname, '../src/capture-view.ts');
const output = buildSync({ entryPoints: [filename], bundle: true, write: false, format: 'cjs', platform: 'node',
  external: ['obsidian', 'obsidian-daily-notes-interface', '@codemirror/*'], loader: { '.wasm': 'binary' },
  define: { __PLUGIN_VERSION__: '"test"', __BUILD_NUMBER__: '"test"' },
}).outputFiles[0].text;
const loaded = new Module(filename, module);
loaded.paths = Module._nodeModulePaths(path.dirname(filename));
const obsidian = { Component: class {}, ItemView: class {}, Modal: class {}, FuzzySuggestModal: class {},
  TFile: class {}, TFolder: class {}, moment, getLanguage: () => 'en', setIcon: (element, name) => { element.icon = name; } };
const originalRequire = loaded.require.bind(loaded);
loaded.require = name => name === 'obsidian' ? obsidian : name === 'obsidian-daily-notes-interface'
  ? { appHasDailyNotesPluginLoaded: () => true } : originalRequire(name);
loaded._compile(output, filename);
const { JournalCaptureView, computeNextRolloverDelay } = loaded.exports;

for (const [description, offset, empty] of [
  ['today with entries', 0, false], ['historical day with entries', -2, false],
  ['empty historical day', -3, true], ['lookback boundary', -365, false],
]) {
  test(`capture rebuild has no bottom controls or empty navigation row: ${description}`, async () => {
    const view = Object.create(JournalCaptureView.prototype);
    view.timelineEl = new Element(); view.timelineScrollEl = { scrollTop: 200 };
    view.currentDate = moment().startOf('day').add(offset, 'days'); view.maxLookbackDays = 365;
    view.days = [];
    view.disposeDays = () => { view.days = []; };
    let navUpdates = 0; view.updateDayNavState = () => { navUpdates++; };
    const day = { el: new Element({ cls: 'jp-day-section', text: empty ? 'No memos on this day' : 'Memo contents' }) };
    view.buildDaySection = async (date, allowEmpty) => {
      assert.equal(date, view.currentDate); assert.equal(allowEmpty, true); return day;
    };
    await view.fullRebuild();
    assert.deepEqual(view.timelineEl.children, [day.el]); // No trailing empty row or spacer.
    assert.equal(view.timelineEl.descendants().some(el => el.cls.includes('jp-timeline-bottom-nav')), false);
    assert.ok(!view.timelineEl.textContent.includes('View previous day'));
    assert.ok(!view.timelineEl.textContent.includes('Back to today'));
    assert.equal(view.days[0], day); assert.equal(navUpdates, 1);
    assert.equal(view.timelineScrollEl.scrollTop, 0); assert.equal(view.exhausted, true);
  });
}

test('top previous/calendar/next controls retain navigation and calendar callbacks', () => {
  const view = Object.create(JournalCaptureView.prototype);
  const parent = new Element(); const actions = [];
  view.navigateDay = delta => actions.push(delta); view.openCalendarPicker = () => actions.push('calendar');
  view.buildDayNavControls(parent);
  assert.deepEqual(view.dayNavEl.children.map(el => el.attrs['aria-label']), ['Previous day', 'Pick a date', 'Next day']);
  assert.deepEqual(view.dayNavEl.children.map(el => el.icon), ['chevron-left', 'calendar', 'chevron-right']);
  view.dayNavEl.children.forEach(el => el.events.click());
  assert.deepEqual(actions, [-1, 'calendar', 1]);
});

function createRolloverView(dayStr, currentTab = 'capture') {
  const view = Object.create(JournalCaptureView.prototype);
  const d = moment(dayStr, 'YYYY-MM-DD').startOf('day');
  view.observedToday = d.clone();
  view.currentDate = d.clone();
  view.currentTab = currentTab;
  view.maxLookbackDays = 365;
  view.rerenderTimer = null;
  view.dateRolloverTimer = null;
  view.dateRolloverClosed = false;
  view.editingEntry = null;
  view.pendingCaptureOverride = null;
  view.statsYearLabelEl = null;
  view.allTimeStats = null;
  view.statsLoading = false;
  view.timelineScrollEl = { scrollTop: 120 };
  view.rebuildCalls = [];
  view.fullRebuild = async (opts) => {
    view.rebuildCalls.push({ date: view.currentDate.format('YYYY-MM-DD'), opts });
  };
  view.renderCaptureTimePillCalls = 0;
  view.renderCaptureTimePill = () => { view.renderCaptureTimePillCalls++; };
  view.renderStatsCalls = 0;
  view.renderStatsContent = () => { view.renderStatsCalls++; };
  return view;
}

test('computeNextRolloverDelay caps at 60s mid-day and hits 00:00:00.250 near midnight', () => {
  assert.equal(computeNextRolloverDelay(new Date(2026, 11, 7, 14, 30, 0, 0)), 60_000);
  assert.equal(computeNextRolloverDelay(new Date(2026, 11, 7, 23, 59, 40, 0)), 20_250);
  assert.equal(computeNextRolloverDelay(new Date(2026, 11, 7, 23, 59, 59, 900)), 1000);
});

test('syncForCurrentDay advances today (single or multi-day) and skips duplicate calls', () => {
  const view = createRolloverView('2026-12-07', 'capture');
  view.pendingCaptureOverride = { date: moment('2026-12-07'), time: '21:00' };

  assert.equal(view.syncForCurrentDay(moment('2026-12-07 23:59:00')), false);
  assert.equal(view.rebuildCalls.length, 0);

  assert.equal(view.syncForCurrentDay(moment('2026-12-08 00:01:00')), true);
  assert.equal(view.currentDate.format('YYYY-MM-DD'), '2026-12-08');
  assert.equal(view.observedToday.format('YYYY-MM-DD'), '2026-12-08');
  assert.deepEqual(view.rebuildCalls, [{ date: '2026-12-08', opts: { preserveScroll: false } }]);
  assert.equal(view.renderCaptureTimePillCalls, 1);

  assert.equal(view.syncForCurrentDay(moment('2026-12-08 09:00:00')), false);
  assert.equal(view.rebuildCalls.length, 1);

  assert.equal(view.syncForCurrentDay(moment('2026-12-10 08:00:00')), true);
  assert.equal(view.currentDate.format('YYYY-MM-DD'), '2026-12-10');
  assert.equal(view.observedToday.format('YYYY-MM-DD'), '2026-12-10');
  assert.deepEqual(view.rebuildCalls[1], { date: '2026-12-10', opts: { preserveScroll: false } });
});

test('syncForCurrentDay keeps historical viewing date and preserves scroll position', () => {
  const view = createRolloverView('2026-12-07', 'capture');
  view.currentDate = moment('2026-12-06', 'YYYY-MM-DD').startOf('day');

  assert.equal(view.syncForCurrentDay(moment('2026-12-08 08:00:00')), true);
  assert.equal(view.currentDate.format('YYYY-MM-DD'), '2026-12-06');
  assert.equal(view.observedToday.format('YYYY-MM-DD'), '2026-12-08');
  assert.deepEqual(view.rebuildCalls, [{ date: '2026-12-06', opts: { preserveScroll: true } }]);
});

test('syncForCurrentDay defers rollover while editing an existing entry', () => {
  const view = createRolloverView('2026-12-07', 'capture');
  view.editingEntry = { day: {}, entry: {} };

  assert.equal(view.syncForCurrentDay(moment('2026-12-08 08:00:00')), false);
  assert.equal(view.currentDate.format('YYYY-MM-DD'), '2026-12-07');
  assert.equal(view.observedToday.format('YYYY-MM-DD'), '2026-12-07');
  assert.equal(view.rebuildCalls.length, 0);

  view.editingEntry = null;
  assert.equal(view.syncForCurrentDay(moment('2026-12-08 08:01:00')), true);
  assert.equal(view.currentDate.format('YYYY-MM-DD'), '2026-12-08');
  assert.equal(view.rebuildCalls.length, 1);
});

test('syncForCurrentDay updates stats across year rollover and avoids clobbering search/location/tag tabs', () => {
  const statsView = createRolloverView('2026-12-31', 'stats');
  statsView.allTimeStats = { totalWords: 10 };
  const yearLabelCalls = [];
  statsView.statsYearLabelEl = { setText: text => yearLabelCalls.push(text) };

  assert.equal(statsView.syncForCurrentDay(moment('2027-01-01 00:05:00')), true);
  assert.equal(statsView.currentDate.format('YYYY-MM-DD'), '2027-01-01');
  assert.equal(statsView.rebuildCalls.length, 0);
  assert.equal(statsView.renderStatsCalls, 1);
  assert.equal(yearLabelCalls.length, 1);
  assert.ok(yearLabelCalls[0].includes('2027'));

  for (const tab of ['search', 'location', 'tag']) {
    const otherView = createRolloverView('2026-12-07', tab);
    assert.equal(otherView.syncForCurrentDay(moment('2026-12-08 09:00:00')), true);
    assert.equal(otherView.currentDate.format('YYYY-MM-DD'), '2026-12-08');
    assert.equal(otherView.observedToday.format('YYYY-MM-DD'), '2026-12-08');
    assert.equal(otherView.rebuildCalls.length, 0);
  }
});

test('syncForCurrentDay clamps future currentDate back to new today on backward clock shift', () => {
  const view = createRolloverView('2026-12-08', 'capture');
  assert.equal(view.syncForCurrentDay(moment('2026-12-07 23:00:00')), true);
  assert.equal(view.currentDate.format('YYYY-MM-DD'), '2026-12-07');
  assert.equal(view.observedToday.format('YYYY-MM-DD'), '2026-12-07');
  assert.deepEqual(view.rebuildCalls, [{ date: '2026-12-07', opts: { preserveScroll: false } }]);
});

test('explicit navigateDay after midnight records real today so subsequent sync keeps yesterday', () => {
  const previousDate = global.Date;
  const view = createRolloverView('2026-12-07', 'capture');
  const todayStr = moment().format('YYYY-MM-DD');
  const yesterday = moment().startOf('day').subtract(1, 'day');
  view.currentDate = moment().startOf('day');
  view.navigateDay(-1);

  assert.equal(view.currentDate.format('YYYY-MM-DD'), yesterday.format('YYYY-MM-DD'));
  assert.equal(view.observedToday.format('YYYY-MM-DD'), todayStr);
  assert.equal(view.syncForCurrentDay(), false);
  assert.equal(view.currentDate.format('YYYY-MM-DD'), yesterday.format('YYYY-MM-DD'));
  assert.equal(global.Date, previousDate);
});

test('setupDateRolloverWatcher registers lifecycle events and cleans timer on close', async () => {
  const previousWindow = global.window;
  const scheduled = [];
  const cleared = [];
  let nextTimerId = 1;
  global.window = {
    setTimeout: (fn, delay) => {
      const id = nextTimerId++;
      scheduled.push({ id, fn, delay });
      return id;
    },
    clearTimeout: id => cleared.push(id),
  };

  try {
    const view = createRolloverView('2026-12-07', 'capture');
    const domEvents = [];
    const workspaceEvents = [];
    const doc = {
      visibilityState: 'hidden',
      defaultView: { name: 'win' },
    };
    view.containerEl = { ownerDocument: doc };
    view.app = {
      workspace: {
        on: (name, cb) => { workspaceEvents.push({ name, cb }); return { name }; },
      },
    };
    view.registerDomEvent = (target, type, cb) => domEvents.push({ target, type, cb });
    view.registerEvent = () => {};

    let syncCalls = 0;
    view.syncForCurrentDay = () => { syncCalls++; return false; };

    view.setupDateRolloverWatcher();

    assert.equal(domEvents.length, 2);
    assert.deepEqual(workspaceEvents.map(e => e.name), ['active-leaf-change', 'layout-change']);
    assert.equal(scheduled.length, 1);

    const visibilityEvent = domEvents.find(e => e.type === 'visibilitychange');
    visibilityEvent.cb();
    assert.equal(syncCalls, 0);
    doc.visibilityState = 'visible';
    visibilityEvent.cb();
    assert.equal(syncCalls, 1);

    domEvents.find(e => e.type === 'focus').cb();
    workspaceEvents[0].cb();
    workspaceEvents[1].cb();
    assert.equal(syncCalls, 4);

    // Timer tick fires sync and reschedules while open
    scheduled[0].fn();
    assert.equal(syncCalls, 5);
    assert.equal(scheduled.length, 2);

    // Cleanup on close cancels active timer and ignores any stray callbacks
    view.cardHoverReconcileTimer = null;
    view.closeRecordingFn = null;
    view.capturePlaceholder = null;
    view.zenBackdrop = null;
    view.zenRefreshTimer = null;
    view.teardownMap = () => {};
    view.rerenderTimer = null;
    view.statsRefreshTimer = null;
    view.tagIndexRefreshTimer = null;
    view.searchDebounceTimer = null;
    view.conflictScanTimer = null;
    view.teardownMobileToolbarAutoHide = () => {};
    view.disposeDays = () => {};
    view.containerEl = { children: [{}, new Element()] };
    await view.onClose();

    assert.equal(view.dateRolloverClosed, true);
    assert.deepEqual(cleared, [scheduled[1].id]);
    assert.equal(view.dateRolloverTimer, null);

    scheduled[1].fn();
    assert.equal(syncCalls, 5);
    assert.equal(scheduled.length, 2);
  } finally {
    if (previousWindow === undefined) delete global.window;
    else global.window = previousWindow;
  }
});

test('concurrent fullRebuild discards stale in-flight build and preserves scroll when requested', async () => {
  const view = Object.create(JournalCaptureView.prototype);
  view.timelineEl = new Element();
  view.timelineScrollEl = { scrollTop: 240 };
  view.currentDate = moment().startOf('day');
  view.observedToday = view.currentDate.clone();
  view.maxLookbackDays = 365;
  view.days = [];
  view.disposeDays = () => { view.days = []; };
  view.updateDayNavState = () => {};

  const resolvers = [];
  const unloaded = [];
  view.buildDaySection = (date) => new Promise(resolve => {
    resolvers.push({ date: date.clone(), resolve });
  });

  const first = view.fullRebuild({ preserveScroll: true });
  const second = view.fullRebuild({ preserveScroll: true });
  assert.equal(resolvers.length, 2);

  const staleDay = { el: new Element({ text: 'stale' }), scope: { unload: () => unloaded.push('stale') } };
  const freshDay = { el: new Element({ text: 'fresh' }), scope: { unload: () => unloaded.push('fresh') } };

  resolvers[1].resolve(freshDay);
  await second;
  resolvers[0].resolve(staleDay);
  await first;

  assert.deepEqual(unloaded, ['stale']);
  assert.deepEqual(view.timelineEl.children, [freshDay.el]);
  assert.deepEqual(view.days, [freshDay]);
  assert.equal(view.timelineScrollEl.scrollTop, 240);
});
