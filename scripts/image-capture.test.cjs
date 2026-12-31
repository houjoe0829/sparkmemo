const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { buildSync } = require('esbuild');

function load(file, obsidian = {}) {
  const filename = path.resolve(__dirname, '..', file);
  const code = buildSync({
    entryPoints: [filename],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*', 'fs', 'os', 'path', 'child_process'],
    loader: { '.wasm': 'binary' },
  }).outputFiles[0].text;
  const loaded = new Module(filename, module);
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = loaded.require.bind(loaded);
  loaded.require = id => (id === 'obsidian' ? obsidian : original(id));
  loaded._compile(code, filename);
  return loaded.exports;
}

class FakeEl {
  constructor(tag, opts = {}) {
    this.tag = tag;
    this.classes = new Set((opts.cls || '').split(/\s+/).filter(Boolean));
    this.attrs = { ...(opts.attr || {}) };
    this.children = [];
    this.listeners = new Map();
    this.disabled = false;
    this.text = opts.text || '';
    this.alt = '';
  }
  createEl(tag, opts = {}) {
    const child = new FakeEl(tag, opts);
    this.children.push(child);
    return child;
  }
  createDiv(opts = {}) { return this.createEl('div', opts); }
  createSpan(opts = {}) { return this.createEl('span', opts); }
  empty() { this.children = []; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
  addClass(cls) { for (const c of cls.split(/\s+/).filter(Boolean)) this.classes.add(c); }
  removeClass(cls) { for (const c of cls.split(/\s+/).filter(Boolean)) this.classes.delete(c); }
  hasClass(cls) { return this.classes.has(cls); }
  toggleClass(cls, force) {
    const add = force === undefined ? !this.classes.has(cls) : Boolean(force);
    if (add) this.classes.add(cls);
    else this.classes.delete(cls);
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  querySelectorAll(cls) {
    const target = cls.startsWith('.') ? cls.slice(1) : cls;
    const out = [];
    const walk = node => {
      for (const child of node.children) {
        if (child.classes.has(target)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function makeFakeCanvas({ toDataURL = () => 'data:image/webp;base64,AA==', toBlob, throwInDraw = false } = {}) {
  const calls = {
    fillRect: 0,
    fillStyle: null,
    drawImage: 0,
    getImageData: 0,
    toBlob: [],
    width: 0,
    height: 0,
  };
  const ctx = {
    set fillStyle(v) { calls.fillStyle = v; },
    get fillStyle() { return calls.fillStyle; },
    fillRect() { calls.fillRect += 1; },
    drawImage() {
      calls.drawImage += 1;
      if (throwInDraw) throw new Error('draw boom');
    },
    getImageData() {
      calls.getImageData += 1;
      throw new Error('getImageData must not be called');
    },
  };
  const canvas = {
    set width(v) { calls.width = v; },
    get width() { return calls.width; },
    set height(v) { calls.height = v; },
    get height() { return calls.height; },
    getContext: () => ctx,
    toDataURL,
    toBlob(cb, type, quality) {
      calls.toBlob.push({ type, quality });
      cb(toBlob ? toBlob(type, quality, calls) : new Blob(['x'], { type }));
    },
  };
  return { canvas, calls };
}

function makeSyntheticJpeg({ includeXmpFirst = false, dateStr = '2026:05:12 09:30:45', latDms = [30, 39, 10], lonDms = [114, 11, 7] } = {}) {
  const parts = [];
  const pushU16 = (arr, v) => arr.push((v >> 8) & 0xff, v & 0xff);
  const pushU32 = (arr, v) => arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const pushAscii = (arr, s) => { for (let i = 0; i < s.length; i++) arr.push(s.charCodeAt(i)); };

  // SOI
  parts.push(0xff, 0xd8);

  if (includeXmpFirst) {
    const xmpPayload = 'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>';
    parts.push(0xff, 0xe1);
    pushU16(parts, 2 + xmpPayload.length);
    pushAscii(parts, xmpPayload);
  }

  // Build big-endian TIFF structure:
  // Header (8): "MM", 0x002a, ifd0Offset=8
  // IFD0 (2 + 2*12 + 4 = 30): ExifIFDPointer (0x8769), GPSIFDPointer (0x8825)
  // ExifIFD starts at 38 (2 + 1*12 + 4 = 18): DateTimeOriginal (0x9003) -> offset 56
  // DateTimeOriginal ASCII (20 bytes including NUL) at 56..75
  // GPSIFD starts at 76 (2 + 4*12 + 4 = 54): LatRef, Lat, LonRef, Lon
  // GPS rationals start at 130 (Lat: 24 bytes, Lon: 24 bytes)
  const tiff = [];
  pushAscii(tiff, 'MM');
  pushU16(tiff, 0x002a);
  pushU32(tiff, 8);

  // IFD0 at 8
  pushU16(tiff, 2);
  pushU16(tiff, 0x8769); pushU16(tiff, 4); pushU32(tiff, 1); pushU32(tiff, 38);
  pushU16(tiff, 0x8825); pushU16(tiff, 4); pushU32(tiff, 1); pushU32(tiff, 76);
  pushU32(tiff, 0);

  // Exif IFD at 38
  const dateWithNull = `${dateStr}\0`;
  pushU16(tiff, 1);
  pushU16(tiff, 0x9003); pushU16(tiff, 2); pushU32(tiff, dateWithNull.length); pushU32(tiff, 56);
  pushU32(tiff, 0);
  pushAscii(tiff, dateWithNull); // 20 bytes -> ends at 76

  // GPS IFD at 76
  pushU16(tiff, 4);
  pushU16(tiff, 0x0001); pushU16(tiff, 2); pushU32(tiff, 2); tiff.push(0x4e, 0x00, 0x00, 0x00); // 'N'
  pushU16(tiff, 0x0002); pushU16(tiff, 5); pushU32(tiff, 3); pushU32(tiff, 130);
  pushU16(tiff, 0x0003); pushU16(tiff, 2); pushU32(tiff, 2); tiff.push(0x45, 0x00, 0x00, 0x00); // 'E'
  pushU16(tiff, 0x0004); pushU16(tiff, 5); pushU32(tiff, 3); pushU32(tiff, 154);
  pushU32(tiff, 0);

  for (const n of [...latDms, ...lonDms]) {
    pushU32(tiff, n);
    pushU32(tiff, 1);
  }

  // APP1 Exif
  parts.push(0xff, 0xe1);
  pushU16(parts, 2 + 6 + tiff.length);
  pushAscii(parts, 'Exif\0\0');
  parts.push(...tiff);

  // SOS
  parts.push(0xff, 0xda, 0x00, 0x02);
  return new Uint8Array(parts).buffer;
}

test('compressImageFile skips compression when disabled or for GIF files', async () => {
  const { compressImageFile } = load('src/image-compression.ts');
  let decodeCalls = 0;
  const runtime = {
    createCanvas: () => makeFakeCanvas().canvas,
    decodeImage: async () => { decodeCalls += 1; throw new Error('should not decode'); },
  };
  const jpg = new File([new Uint8Array(500)], 'a.jpg', { type: 'image/jpeg' });
  const gif = new File([new Uint8Array(500)], 'anim.gif', { type: 'image/gif' });

  assert.equal(await compressImageFile(jpg, { enabled: false, quality: 0.8, maxSize: 1920 }, runtime), jpg);
  assert.equal(await compressImageFile(gif, { enabled: true, quality: 0.8, maxSize: 1920 }, runtime), gif);
  assert.equal(decodeCalls, 0);
});

test('compressImageFile prefers native WebP, downscales, avoids getImageData and closes bitmap', async () => {
  const { compressImageFile, resetNativeWebpSupportCache } = load('src/image-compression.ts');
  resetNativeWebpSupportCache();
  const fake = makeFakeCanvas({
    toBlob: type => new Blob([new Uint8Array(100)], { type }),
  });
  let closed = 0;
  const file = new File([new Uint8Array(1000)], 'photo.png', { type: 'image/png' });
  const result = await compressImageFile(
    file,
    { enabled: true, quality: 0.75, maxSize: 1920, preferJpeg: false },
    {
      createCanvas: () => fake.canvas,
      decodeImage: async () => ({ width: 3840, height: 2160, close: () => { closed += 1; } }),
    },
  );
  assert.equal(result.type, 'image/webp');
  assert.equal(result.size, 100);
  assert.equal(fake.calls.width, 1920);
  assert.equal(fake.calls.height, 1080);
  assert.equal(fake.calls.getImageData, 0);
  assert.deepEqual(fake.calls.toBlob, [{ type: 'image/webp', quality: 0.75 }]);
  assert.equal(fake.calls.fillRect, 0);
  assert.equal(closed, 1);
});

test('compressImageFile uses direct JPEG when preferJpeg or WebP unsupported, filling white only for alpha sources', async () => {
  const { compressImageFile, resetNativeWebpSupportCache } = load('src/image-compression.ts');
  resetNativeWebpSupportCache();

  // iOS preferJpeg with PNG -> white background fill, never tries WebP
  const pngCanvas = makeFakeCanvas({ toBlob: type => new Blob([new Uint8Array(120)], { type }) });
  const pngFile = new File([new Uint8Array(1000)], 'shot.png', { type: 'image/png' });
  const pngOut = await compressImageFile(
    pngFile,
    { enabled: true, quality: 0.8, maxSize: 1920, preferJpeg: true },
    {
      createCanvas: () => pngCanvas.canvas,
      decodeImage: async () => ({ width: 1000, height: 800, close: () => {} }),
    },
  );
  assert.equal(pngOut.type, 'image/jpeg');
  assert.deepEqual(pngCanvas.calls.toBlob, [{ type: 'image/jpeg', quality: 0.8 }]);
  assert.equal(pngCanvas.calls.fillRect, 1);
  assert.equal(pngCanvas.calls.fillStyle, '#ffffff');

  // JPEG source with unsupported WebP -> direct JPEG, no white fill
  const jpgCanvas = makeFakeCanvas({
    toDataURL: () => 'data:image/png;base64,AA==',
    toBlob: type => new Blob([new Uint8Array(120)], { type }),
  });
  const jpgFile = new File([new Uint8Array(1000)], 'cam.jpg', { type: 'image/jpeg' });
  const jpgOut = await compressImageFile(
    jpgFile,
    { enabled: true, quality: 0.8, maxSize: 1920, preferJpeg: false },
    {
      createCanvas: () => jpgCanvas.canvas,
      decodeImage: async () => ({ width: 1920, height: 1440, close: () => {} }),
    },
  );
  assert.equal(jpgOut.type, 'image/jpeg');
  assert.deepEqual(jpgCanvas.calls.toBlob, [{ type: 'image/jpeg', quality: 0.8 }]);
  assert.equal(jpgCanvas.calls.fillRect, 0);
});

test('compressImageFile falls back to JPEG with white fill if WebP toBlob silently returns PNG', async () => {
  const { compressImageFile } = load('src/image-compression.ts');
  const fake = makeFakeCanvas({
    toBlob: type => (type === 'image/webp'
      ? new Blob([new Uint8Array(200)], { type: 'image/png' })
      : new Blob([new Uint8Array(150)], { type: 'image/jpeg' })),
  });
  const file = new File([new Uint8Array(1000)], 'alpha.png', { type: 'image/png' });
  const out = await compressImageFile(
    file,
    { enabled: true, quality: 0.8, maxSize: 1920, preferJpeg: false },
    {
      createCanvas: () => fake.canvas,
      decodeImage: async () => ({ width: 800, height: 600, close: () => {} }),
      supportsNativeWebp: () => true,
    },
  );
  assert.equal(out.type, 'image/jpeg');
  assert.deepEqual(fake.calls.toBlob, [
    { type: 'image/webp', quality: 0.8 },
    { type: 'image/jpeg', quality: 0.8 },
  ]);
  assert.equal(fake.calls.fillRect, 1);
  assert.equal(fake.calls.drawImage, 2);
});

test('compressImageFile keeps original when encoded blob is not smaller and always closes bitmap on error', async () => {
  const { compressImageFile } = load('src/image-compression.ts');
  const smallFile = new File([new Uint8Array(200)], 'small.jpg', { type: 'image/jpeg' });
  const biggerCanvas = makeFakeCanvas({ toBlob: type => new Blob([new Uint8Array(200)], { type }) });
  assert.equal(
    await compressImageFile(
      smallFile,
      { enabled: true, quality: 0.8, maxSize: 1920, preferJpeg: true },
      { createCanvas: () => biggerCanvas.canvas, decodeImage: async () => ({ width: 100, height: 100, close: () => {} }) },
    ),
    smallFile,
  );

  let closed = 0;
  const failingCanvas = makeFakeCanvas({ throwInDraw: true });
  const origError = console.error;
  console.error = () => {};
  try {
    const out = await compressImageFile(
      smallFile,
      { enabled: true, quality: 0.8, maxSize: 1920, preferJpeg: true },
      { createCanvas: () => failingCanvas.canvas, decodeImage: async () => ({ width: 100, height: 100, close: () => { closed += 1; } }) },
    );
    assert.equal(out, smallFile);
    assert.equal(closed, 1);
  } finally {
    console.error = origError;
  }
});

test('readExifMetadata extracts time and GPS in one pass and skips preceding XMP APP1 segments', () => {
  const { readExifMetadata, readExifCaptureDate, readExifGpsLocation } = load('src/exif.ts');
  const jpeg = makeSyntheticJpeg({ includeXmpFirst: true });
  const meta = readExifMetadata(jpeg);
  assert.ok(meta.capturedAt instanceof Date);
  assert.equal(meta.capturedAt.getFullYear(), 2026);
  assert.equal(meta.capturedAt.getMonth(), 4);
  assert.equal(meta.capturedAt.getDate(), 12);
  assert.equal(meta.capturedAt.getHours(), 9);
  assert.equal(meta.capturedAt.getMinutes(), 30);
  assert.ok(meta.gps);
  assert.ok(Math.abs(meta.gps.latitude - (30 + 39 / 60 + 10 / 3600)) < 1e-6);
  assert.ok(Math.abs(meta.gps.longitude - (114 + 11 / 60 + 7 / 3600)) < 1e-6);
  assert.equal(readExifCaptureDate(jpeg)?.getTime(), meta.capturedAt.getTime());
  assert.deepEqual(readExifGpsLocation(jpeg), meta.gps);

  assert.deepEqual(readExifMetadata(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x00]).buffer), { capturedAt: null, gps: null });
  assert.deepEqual(readExifMetadata(new Uint8Array([1, 2, 3]).buffer), { capturedAt: null, gps: null });
});

function createCaptureViewHarness() {
  const notices = [];
  class TFile {
    constructor(p) { this.path = p; this.name = path.basename(p); }
  }
  const mod = load('src/capture-view.ts', {
    TFile,
    TFolder: class {},
    ItemView: class {},
    Modal: class {},
    FuzzySuggestModal: class {},
    Menu: class {},
    Notice: class { constructor(message) { notices.push(message); } },
    Platform: { isMobile: false, isIosApp: false, isMacOS: true },
    getLanguage: () => 'en',
    normalizePath: v => v,
    setIcon: () => {},
  });
  const i18n = load('src/i18n.ts', { getLanguage: () => 'en' });
  const view = Object.create(mod.JournalCaptureView.prototype);
  view.plugin = { settings: { imageTimeCheck: true, imageCompressionEnabled: true, imageCompressionQuality: 0.8, imageCompressionMaxSize: 1920 } };
  view.app = {
    vault: { getResourcePath: f => `app://vault/${f.path}` },
    fileManager: { trashFile: async () => {} },
  };
  view.pendingImages = [];
  view.processingImages = [];
  view.nextProcessingImageId = 1;
  view.composerSessionVersion = 0;
  view.pendingAudio = [];
  view.pendingFiles = [];
  view.pendingLocation = null;
  view.pendingCaptureOverride = null;
  view.pendingFollowUp = null;
  view.editingEntry = null;
  view.existingEditAttachmentPaths = new Set();
  view.editInitialSnapshot = null;
  view.isSubmitting = false;
  view.recordingBusy = false;
  view.inputComposing = false;
  view.zenMode = false;
  view.composerFocused = false;
  view.attachmentListEl = new FakeEl('div', { cls: 'jp-capture-attachments jp-capture-attachments--empty' });
  view.inputCardEl = new FakeEl('div', { cls: 'jp-capture-card jp-capture-card--compact' });
  view.submitBtn = new FakeEl('button', { cls: 'jp-capture-submit jp-capture-submit--disabled' });
  view.textareaEl = { value: '' };
  view.capturePlaceholder = { sync() {} };
  view.renderCaptureTimePill = () => {};
  view.renderLocationPill = () => {};
  view.renderMetadataHintPill = () => {};
  view.renderEditingPill = () => {};
  view.autoResizeTextarea = () => {};
  return { view, TFile, t: i18n.t, notices };
}

test('JournalCaptureView renders loading placeholders immediately, blocks submit, cleans up on success/error/cancel', async () => {
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  const prevWindow = global.window;
  const prevCreateFragment = global.createFragment;
  const created = [];
  const revoked = [];
  global.window = { setTimeout };
  global.createFragment = () => new FakeEl('fragment');
  URL.createObjectURL = () => {
    const u = `blob:preview-${created.length + 1}`;
    created.push(u);
    return u;
  };
  URL.revokeObjectURL = u => { revoked.push(u); };

  try {
    const { view, TFile, t, notices } = createCaptureViewHarness();

    // 1. Success flow
    let releaseCompress;
    const compressGate = new Promise(resolve => { releaseCompress = resolve; });
    view.maybeCompressImage = async file => { await compressGate; return file; };
    view.saveImageToVault = async () => new TFile('attachments/saved.webp');
    view.maybeCheckImageMetadata = async () => {};

    const f1 = new File([new Uint8Array(100)], 'one.png', { type: 'image/png' });
    const p1 = view.addImageFiles([f1]);

    const loadingThumbs = view.attachmentListEl.querySelectorAll('.jp-capture-attachment-thumb--loading');
    assert.equal(loadingThumbs.length, 1);
    assert.equal(loadingThumbs[0].getAttribute('aria-label'), t('capture.processingImage'));
    assert.equal(view.attachmentListEl.hasClass('jp-capture-attachments--empty'), false);
    assert.equal(view.inputCardEl.hasClass('jp-capture-card--compact'), false);
    assert.equal(view.submitBtn.disabled, true);
    let submitted = false;
    view.updateEditedEntry = async () => { submitted = true; return true; };
    await view.handleSubmit();
    assert.equal(submitted, false);

    releaseCompress();
    await p1;
    assert.equal(view.processingImages.length, 0);
    assert.equal(view.pendingImages.length, 1);
    assert.equal(view.attachmentListEl.querySelectorAll('.jp-capture-attachment-thumb--loading').length, 0);
    assert.equal(view.submitBtn.disabled, false);
    assert.equal(revoked.length, 1);
    assert.equal(revoked[0], created[0]);

    // 2. Error flow clears placeholders and revokes URL
    view.maybeCompressImage = async () => { throw new Error('decode failed'); };
    const f2 = new File([new Uint8Array(100)], 'bad.png', { type: 'image/png' });
    await view.addImageFiles([f2]);
    assert.equal(view.processingImages.length, 0);
    assert.equal(view.attachmentListEl.querySelectorAll('.jp-capture-attachment-thumb--loading').length, 0);
    assert.equal(revoked.length, 2);
    assert.equal(notices.length, 1);

    // 3. Cancel mid-processing discards late-resolving save and trashes saved file
    view.pendingImages = [];
    const trashed = [];
    view.app.fileManager.trashFile = async file => { trashed.push(file.path); };
    let releaseSave;
    const saveGate = new Promise(resolve => { releaseSave = resolve; });
    view.maybeCompressImage = async file => file;
    view.saveImageToVault = async () => { await saveGate; return new TFile('attachments/late.webp'); };
    const f3 = new File([new Uint8Array(100)], 'late.png', { type: 'image/png' });
    const p3 = view.addImageFiles([f3]);
    await new Promise(r => setTimeout(r, 10));
    view.cancelEdit();
    assert.equal(view.processingImages.length, 0);
    assert.equal(revoked.length, 3);
    releaseSave();
    await p3;
    assert.equal(view.pendingImages.length, 0);
    assert.deepEqual(trashed, ['attachments/late.webp']);
  } finally {
    URL.createObjectURL = prevCreate;
    URL.revokeObjectURL = prevRevoke;
    if (prevWindow === undefined) delete global.window;
    else global.window = prevWindow;
    if (prevCreateFragment === undefined) delete global.createFragment;
    else global.createFragment = prevCreateFragment;
  }
});

test('maybeCheckImageMetadata slices JPEG header and reads arrayBuffer only once', async () => {
  const { EXIF_HEADER_MAX_BYTES } = load('src/exif.ts');
  const { view } = createCaptureViewHarness();
  const jpeg = makeSyntheticJpeg({ includeXmpFirst: true });
  let sliceArgs = null;
  let bufferReads = 0;
  let confirmed = null;
  view.confirmAndApplyMetadata = async (capturedAt, _diff, gps) => { confirmed = { capturedAt, gps }; };

  const fakeFile = {
    type: 'image/jpeg',
    lastModified: Date.now(),
    slice(start, end) {
      sliceArgs = [start, end];
      return {
        arrayBuffer: async () => {
          bufferReads += 1;
          return jpeg;
        },
      };
    },
    arrayBuffer: async () => {
      throw new Error('full-file arrayBuffer should not be called');
    },
  };

  await view.maybeCheckImageMetadata([fakeFile]);
  assert.deepEqual(sliceArgs, [0, EXIF_HEADER_MAX_BYTES]);
  assert.equal(bufferReads, 1);
  assert.ok(confirmed);
  assert.ok(confirmed.capturedAt instanceof Date);
  assert.ok(confirmed.gps);
});

test('main bundle does not include @jsquash/webp or webp_enc WASM', () => {
  const built = buildSync({
    entryPoints: [path.resolve(__dirname, '../src/main.ts')],
    bundle: true,
    format: 'cjs',
    target: 'es2018',
    write: false,
    metafile: true,
    external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*', 'fs', 'os', 'path', 'child_process'],
    loader: { '.wasm': 'binary' },
    define: {
      __PLUGIN_VERSION__: '"0.3.1"',
      __BUILD_NUMBER__: '"0"',
    },
  });
  const inputs = Object.keys(built.metafile.inputs);
  assert.equal(inputs.some(f => f.includes('webp_enc') || f.includes('@jsquash/webp')), false);
  assert.equal(built.outputFiles[0].text.includes('webp_enc'), false);
});
