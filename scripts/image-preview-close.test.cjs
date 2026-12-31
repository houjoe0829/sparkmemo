const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { checkCss } = require('./check-css.cjs');

const css = readFileSync(path.join(__dirname, '../styles.css'), 'utf8');

test('Spark Memo styles.css 通过 check-css 规则检查（无 !important、无 :has()）', () => {
  const result = checkCss(css);
  assert.deepEqual(result.errors, []);
});

test('图片预览关闭按钮同时兼容新版 .modal-header-button 与旧版 .modal-close-button', () => {
  const mainRule = css.match(
    /\.modal-container \.modal\.jp-image-preview-modal > \.modal-close-button,\s*\.modal-container \.modal\.jp-image-preview-modal > \.modal-header-button\s*\{([^}]*)\}/
  );
  assert.ok(mainRule, '缺少兼顾新旧类名的关闭按钮主规则');
  const body = mainRule[1];
  assert.match(body, /--raised:\s*none\s*;/);
  assert.match(body, /--icon-color:\s*#ffffff\s*;/);
  assert.match(body, /color:\s*#ffffff\s*;/);
  assert.match(body, /top:\s*calc\(max\(var\(--safe-area-inset-top,\s*env\(safe-area-inset-top,\s*0px\)\),\s*12px\)\s*\+\s*8px\)\s*;/);
  assert.match(body, /inset-inline-end:\s*max\(16px,\s*var\(--safe-area-inset-right,\s*env\(safe-area-inset-right,\s*0px\)\)\)\s*;/);
  assert.match(body, /border-radius:\s*999px\s*;/);

  assert.match(
    css,
    /body\.is-mobile \.modal-container \.modal\.jp-image-preview-modal > \.modal-close-button,\s*body\.is-mobile \.modal-container \.modal\.jp-image-preview-modal > \.modal-header-button\s*\{[^}]*width:\s*44px;[^}]*min-width:\s*44px;[^}]*max-width:\s*44px;[^}]*height:\s*44px;[^}]*min-height:\s*44px;[^}]*max-height:\s*44px;/s
  );
  assert.match(
    css,
    /body\.is-mobile \.modal-container \.modal\.jp-image-preview-modal > \.modal-close-button svg\.svg-icon,\s*body\.is-mobile \.modal-container \.modal\.jp-image-preview-modal > \.modal-header-button svg\.svg-icon\s*\{[^}]*width:\s*20px;[^}]*height:\s*20px;[^}]*flex:\s*0 0 auto;/s
  );
  assert.match(
    css,
    /body\.is-mobile\.is-floating-nav\.is-ios \.modal-container \.modal\.jp-image-preview-modal > \.modal-close-button::after,\s*body\.is-mobile\.is-floating-nav\.is-ios \.modal-container \.modal\.jp-image-preview-modal > \.modal-header-button::after\s*\{\s*display:\s*none;\s*\}/
  );
  assert.match(
    css,
    /\.jp-image-preview-img\s*\{[^}]*-webkit-touch-callout:\s*none;/s
  );
  assert.match(
    css,
    /body\.is-mobile \.jp-image-preview-img\.jp-image-preview-menu-target\s*\{[^}]*outline:\s*2px solid rgba\(255,\s*255,\s*255,\s*0\.55\);/s
  );
});
