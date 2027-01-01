const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

function loadShareCard() {
  const filename = path.resolve(__dirname, '../src/share-card.ts');
  const code = esbuild.buildSync({
    entryPoints: [filename],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: ['obsidian'],
  }).outputFiles[0].text;
  const loaded = new Module(filename, module);
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  loaded._compile(code, filename);
  return loaded.exports;
}

function createMockCanvas() {
  const calls = [];
  const makeGrad = () => ({ addColorStop() {} });
  const ctx = {
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    measureText(text) {
      let width = 0;
      for (const ch of String(text)) {
        width += /[A-Za-z0-9 .,!?;:'"()-]/.test(ch) ? 7 : 14;
      }
      return { width };
    },
    setTransform(...args) { calls.push(['setTransform', ...args]); },
    createLinearGradient: makeGrad,
    createRadialGradient: makeGrad,
    fillRect(...args) { calls.push(['fillRect', ...args]); },
    fillText(text, ...args) { calls.push(['fillText', text, ...args]); },
    drawImage(...args) { calls.push(['drawImage', ...args]); },
    beginPath() {},
    closePath() {},
    moveTo(...args) { calls.push(['moveTo', ...args]); },
    lineTo(...args) { calls.push(['lineTo', ...args]); },
    arc() {},
    arcTo() {},
    quadraticCurveTo() {},
    fill() {},
    stroke() {},
    clip() {},
    save() {},
    restore() {},
    translate() {},
    rotate() {},
  };
  return {
    width: 0,
    height: 0,
    calls,
    getContext(id) { return id === '2d' ? ctx : null; },
  };
}

test('prepareShareCardContent strips thread metadata, location tag, images, audio, and files while parsing markdown blocks', () => {
  const sc = loadShareCard();
  const raw = [
    '今天在西湖边读完了 [[Book Note|阅读笔记]]，参考 [官方文档](https://example.com) #reading #2026',
    '> 保持耐心，慢慢走。',
    '- [x] 完成草稿',
    '- 记录想法 **重点** 和 *细节* 与 `code()`',
    '```js',
    'console.log("hi");',
    '```',
    '![[Attachments/photo1.jpg]]',
    '![remote](https://example.com/pic.png)',
    '![[Attachments/voice.m4a]]',
    '![[Attachments/report.pdf]]',
    '[西湖区](geo:30.2741,120.1551) [[2026-03-01#^sm-abc123|↩]] ^sm-xyz789',
  ].join('\n');

  const prepared = sc.prepareShareCardContent(raw);
  assert.deepEqual(prepared.location, { name: '西湖区', latitude: 30.2741, longitude: 120.1551 });
  assert.deepEqual(prepared.images, [
    { src: 'Attachments/photo1.jpg', kind: 'vault' },
    { src: 'https://example.com/pic.png', kind: 'external', alt: 'remote' },
  ]);
  assert.equal(prepared.audioCount, 1);
  assert.deepEqual(prepared.fileNames, ['report.pdf']);

  assert.equal(prepared.blocks[0].type, 'paragraph');
  assert.deepEqual(
    prepared.blocks[0].runs.filter(r => r.kind === 'link').map(r => r.text),
    ['阅读笔记', '官方文档'],
  );
  assert.deepEqual(
    prepared.blocks[0].runs.filter(r => r.kind === 'tag').map(r => r.text),
    ['#reading'],
  );
  assert.equal(prepared.blocks[1].type, 'quote');
  assert.equal(prepared.blocks[2].type, 'list');
  assert.equal(prepared.blocks[2].marker, '☑');
  assert.equal(prepared.blocks[3].type, 'list');
  assert.equal(prepared.blocks[3].marker, '•');
  assert.deepEqual(
    prepared.blocks[3].runs.filter(r => r.kind === 'bold' || r.kind === 'italic' || r.kind === 'code').map(r => [r.kind, r.text]),
    [['bold', '重点'], ['italic', '细节'], ['code', 'code()']],
  );
  assert.equal(prepared.blocks[4].type, 'code');
  assert.deepEqual(prepared.blocks[4].lines, ['console.log("hi");']);
});

test('prepareShareCardContent strips HTML/Obsidian comments, unescapes markdown, shortens bare URLs, and parses highlight/strikethrough', () => {
  const sc = loadShareCard();
  const raw = [
    '代码提交：feat\\(locations\\): 点击位置标签新增双选项菜单',
    '仓库：sparkmemo https://github.com/houjoe0829/sparkmemo/commit/9add0aa',
    '==高亮重点== 与 ~~旧方案~~',
    '#commit <!-- craftian-commit:v1:59738f7074c4211df2235d8f7b70d8cc7fb67ead4a9ff950429fc028d9413520 -->',
    '%% 仅自己可见的注释 %%',
    '```html',
    '<!-- 代码块里的注释保留 -->',
    '```',
  ].join('\n');

  const prepared = sc.prepareShareCardContent(raw);
  const allText = prepared.blocks
    .flatMap(b => (b.type === 'code' ? b.lines : b.runs.map(r => r.text)))
    .join('\n');

  assert.ok(allText.includes('feat(locations)'));
  assert.ok(!allText.includes('\\('));
  assert.ok(!allText.includes('craftian-commit'));
  assert.ok(!allText.includes('仅自己可见'));
  assert.ok(allText.includes('<!-- 代码块里的注释保留 -->'));

  const paraRuns = prepared.blocks[0].runs;
  assert.ok(paraRuns.some(r => r.kind === 'link' && r.text === 'github.com'));
  assert.ok(paraRuns.some(r => r.kind === 'highlight' && r.text === '高亮重点'));
  assert.ok(paraRuns.some(r => r.kind === 'strike' && r.text === '旧方案'));
  assert.ok(paraRuns.some(r => r.kind === 'tag' && r.text === '#commit'));
});

test('formatShareCardDateParts formats editorial calendar header across all four locales', () => {
  const sc = loadShareCard();
  const date = new Date(2026, 11, 26);
  assert.deepEqual(sc.formatShareCardDateParts(date, 'zh'), { day: '26', monthYearWeekday: '2026年12月 · 周六' });
  assert.deepEqual(sc.formatShareCardDateParts(date, 'zh-TW'), { day: '26', monthYearWeekday: '2026年12月 · 週六' });
  assert.deepEqual(sc.formatShareCardDateParts(date, 'ja'), { day: '26', monthYearWeekday: '2026年12月 · 土' });
  assert.deepEqual(sc.formatShareCardDateParts(date, 'en'), { day: '26', monthYearWeekday: 'Dec 2026 · Sat' });
});

test('wrapInlineRuns handles CJK kinsoku punctuation, long URLs, and emoji grapheme clusters', () => {
  const sc = loadShareCard();
  const measure = text => sc.segmentGraphemes(text).length * 10;

  // Punctuation at exact boundary pulls preceding character to the next line.
  const cjk = sc.wrapInlineRuns([{ text: '一二三四，五', kind: 'text' }], 40, measure);
  assert.equal(cjk.length, 2);
  assert.equal(cjk[0].segments.map(s => s.text).join(''), '一二三');
  assert.equal(cjk[1].segments.map(s => s.text).join(''), '四，五');

  // Extra-long URL wraps cleanly inside maxWidth.
  const url = 'https://example.com/very/long/path/segment';
  const wrappedUrl = sc.wrapInlineRuns([{ text: url, kind: 'link' }], 80, measure);
  assert.ok(wrappedUrl.length >= 4);
  for (const line of wrappedUrl) {
    assert.ok(line.width <= 80);
  }

  // Family emoji stays intact as one grapheme cluster.
  const emoji = '👨‍👩‍👧‍👦';
  assert.equal(sc.segmentGraphemes(`A${emoji}B`).length, 3);
  const emojiLines = sc.wrapInlineRuns([{ text: `A${emoji}B`, kind: 'text' }], 20, measure);
  assert.ok(emojiLines.some(line => line.segments.map(s => s.text).join('').includes(emoji)));
});

test('computePhotoGridLayout produces expected slot geometry for 1, 2, 3, 4, 6, and 11 photos', () => {
  const sc = loadShareCard();
  const single = sc.computePhotoGridLayout([{ width: 400, height: 1200 }], 408);
  assert.equal(single.slots.length, 1);
  assert.equal(single.slots[0].h, 480);

  const pair = sc.computePhotoGridLayout([{ width: 100, height: 100 }, { width: 100, height: 100 }], 408, 8);
  assert.equal(pair.slots.length, 2);
  assert.equal(pair.slots[0].w, 200);
  assert.equal(pair.slots[1].x, 208);

  const trio = sc.computePhotoGridLayout([{ width: 1, height: 1 }, { width: 1, height: 1 }, { width: 1, height: 1 }], 408, 8);
  assert.equal(trio.slots.length, 3);
  assert.equal(trio.slots[0].w, 408);
  assert.equal(trio.slots[1].w, 200);

  const quad = sc.computePhotoGridLayout(Array.from({ length: 4 }, () => ({ width: 1, height: 1 })), 408, 8);
  assert.equal(quad.slots.length, 4);
  assert.equal(quad.slots[3].y, quad.slots[0].h + 8);

  const six = sc.computePhotoGridLayout(Array.from({ length: 6 }, () => ({ width: 1, height: 1 })), 408, 8);
  assert.equal(six.slots.length, 6);
  assert.equal(six.slots[5].overflowCount, 0);

  const eleven = sc.computePhotoGridLayout(Array.from({ length: 11 }, () => ({ width: 1, height: 1 })), 408, 8);
  assert.equal(eleven.slots.length, 9);
  assert.equal(eleven.slots[8].overflowCount, 2);
});

test('formatShareCardDate, buildShareCardFileName, and computeSafeCanvasScale work across locales and limits', () => {
  const sc = loadShareCard();
  const date = new Date(2026, 11, 26); // Saturday, Dec 26, 2026
  assert.equal(sc.formatShareCardDate(date, 'zh'), '2026年12月26日 周六');
  assert.equal(sc.formatShareCardDate(date, 'zh-TW'), '2026年12月26日 週六');
  assert.equal(sc.formatShareCardDate(date, 'ja'), '2026年12月26日（土）');
  assert.equal(sc.formatShareCardDate(date, 'en'), 'Dec 26, 2026 · Sat');

  assert.equal(sc.buildShareCardFileName('2026-12-26', '20:43'), 'spark-memo-2026-12-26-2043.png');

  assert.equal(sc.computeSafeCanvasScale(520, 600, 2), 2);
  const clamped = sc.computeSafeCanvasScale(520, 12000, 2);
  assert.equal(clamped, 1);
  const partial = sc.computeSafeCanvasScale(520, 5000, 2);
  assert.ok(partial > 1 && partial < 2);
});

test('renderShareCardToCanvas draws all four themes and toggle combinations without errors', () => {
  const sc = loadShareCard();
  const content = sc.prepareShareCardContent('写一段话 #memo\n![[photo.png]]\n![[note.m4a]]\n[杭州市](geo:30.27,120.15)');
  const fakeImg = { source: {}, width: 800, height: 600 };

  for (const theme of sc.SHARE_CARD_THEMES) {
    const canvas = createMockCanvas();
    const size = sc.renderShareCardToCanvas(canvas, {
      dateLabel: '2026年12月26日 周六',
      timestamp: '20:43',
      content,
      images: [fakeImg],
      options: { theme, showTime: true, showLocation: true, showWatermark: true },
      accentColor: '#7c3aed',
      labels: { audioLabel: '语音录音', emptyLabel: '（空 memo）', watermark: 'Spark Memo' },
    });
    assert.ok(size.width > 520);
    assert.ok(size.height > 400);
    const drawnTexts = canvas.calls.filter(c => c[0] === 'fillText').map(c => c[1]);
    assert.ok(drawnTexts.includes('20:43'));
    assert.ok(drawnTexts.includes('杭州市'));
    assert.ok(drawnTexts.includes('Spark Memo'));
    assert.ok(drawnTexts.includes('语音录音'));
    assert.equal(canvas.calls.filter(c => c[0] === 'drawImage').length, 1);
  }

  // Hidden meta & watermark omit those text runs.
  const bareCanvas = createMockCanvas();
  sc.renderShareCardToCanvas(bareCanvas, {
    dateLabel: '2026年12月26日 周六',
    timestamp: '20:43',
    content,
    images: [],
    options: { theme: 'minimal', showTime: false, showLocation: false, showWatermark: false },
    accentColor: 'invalid-color',
    labels: { audioLabel: '语音录音', emptyLabel: '（空 memo）', watermark: 'Spark Memo' },
  });
  const bareTexts = bareCanvas.calls.filter(c => c[0] === 'fillText').map(c => c[1]);
  assert.ok(!bareTexts.includes('20:43'));
  assert.ok(!bareTexts.includes('杭州市'));
  assert.ok(!bareTexts.includes('Spark Memo'));
});

test('share card parses underscore italic, bold-italic, and horizontal rules safely', () => {
  const sc = loadShareCard();
  const runs = sc.parseInlineRuns('_斜体_ 和 foo_bar_baz 和 ***粗斜体*** 和 ___下划线粗斜体___ 和 foo__bar__baz');
  assert.ok(runs.some(r => r.kind === 'italic' && r.text === '斜体'));
  assert.ok(runs.some(r => r.kind === 'bold-italic' && r.text === '粗斜体'));
  assert.ok(runs.some(r => r.kind === 'bold-italic' && r.text === '下划线粗斜体'));
  assert.ok(runs.some(r => r.kind === 'text' && r.text.includes('foo_bar_baz')));
  assert.ok(runs.some(r => r.kind === 'text' && r.text.includes('foo__bar__baz')));

  const content = sc.prepareShareCardContent([
    '---',
    '上段文字',
    '---',
    '',
    '***',
    '___',
  ].join('\n'));
  const dividers = content.blocks.filter(b => b.type === 'divider');
  assert.equal(dividers.length, 3);
  const paragraph = content.blocks.find(b => b.type === 'paragraph');
  assert.ok(paragraph);

  for (const theme of sc.SHARE_CARD_THEMES) {
    const canvas = createMockCanvas();
    sc.renderShareCardToCanvas(canvas, {
      dateLabel: '2026年12月30日 周三',
      timestamp: '21:20',
      content,
      images: [],
      options: { theme, showTime: true, showLocation: false, showWatermark: true },
      accentColor: '#7c3aed',
      labels: { audioLabel: '语音录音', emptyLabel: '（空 memo）', watermark: 'Spark Memo' },
    });
    const horizontalLines = canvas.calls.filter(c => c[0] === 'lineTo');
    // Header divider + 3 content dividers + footer divider = 5 horizontal lines
    assert.equal(horizontalLines.length, 5);
  }
});

test('prepareShareCardContent compacts non-md wikilink paths and extensions while keeping aliases', () => {
  const sc = loadShareCard();
  const content = sc.prepareShareCardContent(
    '查看 [[Maps/梳理.canvas]]、[[2-Areas/原型页.remix]]、[[Tables/清单.base|清单别名]] 与 [[Projects/方案.md#背景]]',
  );
  assert.deepEqual(
    content.blocks[0].runs.filter(r => r.kind === 'link').map(r => r.text),
    ['梳理', '原型页', '清单别名', '方案'],
  );
});
