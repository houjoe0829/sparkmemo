const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { buildSync } = require('esbuild');

const mapViewPath = path.resolve(__dirname, '../src/map-view.ts');
const compiled = buildSync({
  entryPoints: [mapViewPath],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
}).outputFiles[0].text;

const m = new Module(mapViewPath, module);
m._compile(compiled, mapViewPath);

const {
  MAP_MAX_ZOOM,
  MAP_MIN_ZOOM,
  beginPinchSession,
  commitPinchSession,
  panPinchSession,
  rebasePinchSession,
  updatePinchZoom,
} = m.exports;

function makeSession(overrides = {}) {
  return beginPinchSession({
    layoutZoom: 1,
    worldPx: 1000,
    mapH: 560,
    baseHeight: 560,
    paneW: 360,
    startScrollLeft: 1320,
    startScrollTop: 0,
    midX: 180,
    midY: 280,
    dist: 100,
    ...overrides,
  });
}

function screenPointFromContent(session, contentX, contentY) {
  return {
    x: contentX * session.current.scale + session.current.tx - session.startScrollLeft,
    y: contentY * session.current.scale + session.current.ty - session.startScrollTop,
  };
}

function assertCommitContinuity(session) {
  const beforeCenterContentX =
    (session.paneW / 2 + session.startScrollLeft - session.current.tx) / session.current.scale;
  const beforeCenterContentY =
    (session.baseHeight / 2 + session.startScrollTop - session.current.ty) / session.current.scale;

  const commit = commitPinchSession(session);
  const newMapH = Math.round(session.baseHeight * commit.zoom);
  const newWorldPx = session.worldPx * (commit.zoom / session.layoutZoom);
  const newScrollLeft = newWorldPx + commit.normX * newWorldPx - commit.ax;
  const newScrollTop = Math.max(0, Math.min(newMapH - session.baseHeight, commit.normY * newMapH - commit.ay));

  const scaleRatio = commit.zoom / session.layoutZoom;
  const beforeMod = (((beforeCenterContentX / session.worldPx) % 1) + 1) % 1;
  const afterContentX = newScrollLeft + session.paneW / 2;
  const afterMod = (((afterContentX / newWorldPx) % 1) + 1) % 1;
  let deltaNormX = afterMod - beforeMod;
  if (deltaNormX > 0.5) deltaNormX -= 1;
  if (deltaNormX < -0.5) deltaNormX += 1;
  const dxPx = deltaNormX * newWorldPx;

  const afterCenterY = newScrollTop + session.baseHeight / 2;
  const expectedCenterY = (beforeCenterContentY / session.mapH) * newMapH;
  const dyPx = afterCenterY - expectedCenterY;

  assert.ok(Math.abs(dxPx) < 0.5, `Expected horizontal drift < 0.5px, got ${dxPx} (zoom=${commit.zoom}, ratio=${scaleRatio})`);
  assert.ok(Math.abs(dyPx) < 1.0, `Expected vertical drift < 1px, got ${dyPx} (zoom=${commit.zoom})`);
}

test('pinch zooms from 1x to 3x and clamps strictly to [MAP_MIN_ZOOM, MAP_MAX_ZOOM]', () => {
  const s0 = makeSession();
  const s3 = updatePinchZoom(s0, 180, 280, 300);
  assert.ok(Math.abs(s3.current.zoom - 3) < 1e-6);
  assert.ok(Math.abs(s3.current.scale - 3) < 1e-6);

  const sOver = updatePinchZoom(s0, 180, 280, 1200);
  assert.equal(sOver.current.zoom, MAP_MAX_ZOOM);

  const sUnder = updatePinchZoom(s0, 180, 280, 10);
  assert.equal(sUnder.current.zoom, MAP_MIN_ZOOM);
});

test('pinch with moving midpoint keeps the anchored geographic point under fingers', () => {
  const s0 = makeSession({ midX: 120, midY: 200, dist: 100 });
  const anchorX = s0.originX;
  const anchorY = s0.originY;

  const s1 = updatePinchZoom(s0, 240, 310, 250);
  const pos = screenPointFromContent(s1, anchorX, anchorY);
  assert.ok(Math.abs(pos.x - 240) < 1e-3, `Expected x=240, got ${pos.x}`);
  assert.ok(Math.abs(pos.y - 310) < 1e-3, `Expected y=310, got ${pos.y}`);
});

test('commitPinchSession preserves viewport centre when zooming in and out', () => {
  const zoomIn = updatePinchZoom(makeSession({ layoutZoom: 1, worldPx: 1000, mapH: 560 }), 160, 260, 350);
  assert.ok(Math.abs(zoomIn.current.zoom - 3.5) < 1e-6);
  assertCommitContinuity(zoomIn);

  const layoutZoom = 6;
  const zoomOutBase = makeSession({
    layoutZoom,
    worldPx: 6000,
    mapH: 3360,
    startScrollLeft: 7900,
    startScrollTop: 1200,
    midX: 200,
    midY: 240,
    dist: 300,
  });
  const zoomOut = updatePinchZoom(zoomOutBase, 170, 260, 70);
  assert.ok(Math.abs(zoomOut.current.zoom - 1.4) < 1e-6);
  assertCommitContinuity(zoomOut);
});

test('2 -> 1 -> 2 finger transition rebases without jumping and commits cleanly', () => {
  const s0 = makeSession({ midX: 180, midY: 280, dist: 100 });
  const s1 = updatePinchZoom(s0, 180, 280, 220);
  const sPan = panPinchSession(s1, 60, -40);
  const beforeRebase = { ...sPan.current };

  const sRebased = rebasePinchSession(sPan, 140, 220, 120);
  assert.deepEqual(sRebased.current, beforeRebase);

  const anchorX = sRebased.originX;
  const anchorY = sRebased.originY;
  const s2 = updatePinchZoom(sRebased, 190, 260, 180);
  const pos = screenPointFromContent(s2, anchorX, anchorY);
  assert.ok(Math.abs(pos.x - 190) < 1e-3, `Expected x=190, got ${pos.x}`);
  assert.ok(Math.abs(pos.y - 260) < 1e-3, `Expected y=260, got ${pos.y}`);
  assertCommitContinuity(s2);
});

test('horizontal world wrapping keeps 3 copies covering the viewport and normX exact', () => {
  const s0 = makeSession({
    layoutZoom: 2,
    worldPx: 2000,
    mapH: 1120,
    baseHeight: 560,
    paneW: 360,
    startScrollLeft: 2000,
    startScrollTop: 200,
    midX: 180,
    midY: 280,
    dist: 100,
  });

  // Pan far beyond one full world width to the right and left.
  const farRight = panPinchSession(s0, 3400, 0);
  const scaledWRight = farRight.worldPx * farRight.current.scale;
  assert.ok(farRight.current.tx <= farRight.startScrollLeft);
  assert.ok(farRight.current.tx + scaledWRight * 3 >= farRight.startScrollLeft + farRight.paneW);
  assertCommitContinuity(farRight);

  const farLeft = panPinchSession(s0, -3400, 0);
  const scaledWLeft = farLeft.worldPx * farLeft.current.scale;
  assert.ok(farLeft.current.tx <= farLeft.startScrollLeft);
  assert.ok(farLeft.current.tx + scaledWLeft * 3 >= farLeft.startScrollLeft + farLeft.paneW);
  assertCommitContinuity(farLeft);
});

test('vertical bounds stay locked at 1x and clamped when zoomed', () => {
  const at1x = makeSession({ layoutZoom: 1, mapH: 560, baseHeight: 560, startScrollTop: 0 });
  const pannedUp = panPinchSession(at1x, 0, -200);
  const pannedDown = panPinchSession(at1x, 0, 200);
  assert.equal(pannedUp.current.ty, 0);
  assert.equal(pannedDown.current.ty, 0);

  const zoomed = updatePinchZoom(at1x, 180, 280, 250);
  const overTop = panPinchSession(zoomed, 0, 5000);
  const overBottom = panPinchSession(zoomed, 0, -5000);
  const scaledH = zoomed.mapH * zoomed.current.scale;
  assert.equal(overTop.current.ty, 0);
  assert.ok(Math.abs(overBottom.current.ty - (zoomed.baseHeight - scaledH)) < 1e-6);
});

test('static regression checks for mobile map zoom styles and event wiring', () => {
  const css = readFileSync(path.resolve(__dirname, '../styles.css'), 'utf8');
  const captureView = readFileSync(path.resolve(__dirname, '../src/capture-view.ts'), 'utf8');

  const wrapMatch = css.match(/\.jp-map-wrap\s*\{[^}]*\}/);
  assert.ok(wrapMatch, '.jp-map-wrap rule should exist');
  assert.match(wrapMatch[0], /touch-action:\s*none\s*;/);

  const svgMatch = css.match(/\.jp-map-svg\s*\{[^}]*\}/);
  assert.ok(svgMatch, '.jp-map-svg rule should exist');
  assert.match(svgMatch[0], /transform-origin:\s*0 0\s*;/);

  const startIdx = captureView.indexOf('private renderLocationMap()');
  assert.ok(startIdx >= 0, 'renderLocationMap should exist');
  const endIdx = captureView.indexOf('private measureMapHeight(', startIdx);
  assert.ok(endIdx > startIdx, 'measureMapHeight should follow renderLocationMap');
  const body = captureView.slice(startIdx, endIdx);

  assert.equal(body.includes('wrap.empty()'), false, 'renderLocationMap must not call wrap.empty()');
  assert.match(body, /addEventListener\('touchstart'[\s\S]*?\{ passive: false \}/);
  assert.match(body, /addEventListener\('touchcancel'/);
  assert.match(body, /addEventListener\('gesturestart'/);
  assert.match(body, /addEventListener\('gesturechange'/);
  assert.match(body, /lakesGroup\.classList\.add\('is-hidden'\)/);
  assert.match(body, /wrap\.scrollLeft\s*-=\s*stepDx/);
  assert.equal(body.includes('panStartScrollLeft'), false, 'single-finger pan must use incremental deltas across wrap seams');

  for (const match of captureView.matchAll(/createSvg\([^)]*cls:\s*(['"`])([^'"`]+)\1/g)) {
    assert.equal(/\s/.test(match[2]), false, `createSvg string cls must not contain spaces: ${match[2]}`);
  }

  const mapScrollMatch = css.match(/\.jp-timeline-scroll\.jp-timeline-scroll--map\s*\{[^}]*\}/);
  assert.ok(mapScrollMatch, '.jp-timeline-scroll.jp-timeline-scroll--map rule should exist');
  assert.match(mapScrollMatch[0], /overflow:\s*hidden\s*;/);
  assert.match(mapScrollMatch[0], /padding-left:\s*0\s*;/);
  assert.match(mapScrollMatch[0], /padding-bottom:\s*0\s*;/);

  const mobileWrapMatch = css.match(/\.is-mobile \.jp-map-wrap\s*\{[^}]*\}/);
  assert.ok(mobileWrapMatch, '.is-mobile .jp-map-wrap rule should exist');
  assert.match(mobileWrapMatch[0], /overflow:\s*hidden\s*;/);

  const ctrlBtnMatch = css.match(/\.jp-map-ctrl-btn\.jp-map-ctrl-btn\.jp-map-ctrl-btn\s*\{[^}]*\}/);
  assert.ok(ctrlBtnMatch, 'triple-specificity .jp-map-ctrl-btn rule should exist');
  assert.match(ctrlBtnMatch[0], /width:\s*28px\s*;/);
  assert.match(ctrlBtnMatch[0], /height:\s*28px\s*;/);
  assert.match(ctrlBtnMatch[0], /padding:\s*0\s*;/);

  const teardownStart = captureView.indexOf('private teardownMap()');
  const teardownEnd = captureView.indexOf('private renderLocationMap()', teardownStart);
  const teardownBody = captureView.slice(teardownStart, teardownEnd);
  assert.match(teardownBody, /removeClass\('jp-timeline-scroll--map'\)/);
  assert.match(body, /addClass\('jp-timeline-scroll--map'\)/);
  assert.match(body, /const MAP_EDGE_SWIPE_GUARD_PX = 28;/);
  assert.match(body, /edgeSwipePassThrough = true;/);
});
