# AGENTS.md

This file provides guidance to Codex (Codex.ai/code) when working with code in this repository.

## Overview

**Spark Memo** is an Obsidian plugin for journaling. It highlights and manages `HH:MM` timestamps in a designated Memo section, provides a quick-capture sidebar (record / search / tags / locations / stats) for jotting down text, images, and voice recordings straight into today's daily note, plots every geo-tagged memo on a bundled offline world map, and includes a multi-language (简体中文 / 繁體中文 / English / 日本語) UI that follows Obsidian by default or uses an independent plugin preference.

The project started as a fork of [zhaohongxuan/journal-partner](https://github.com/zhaohongxuan/journal-partner) (a single-file timestamp-highlighting plugin) and has since grown well beyond it — the codebase is now split across several modules and the plugin ID/branding is `spark-memo` / Spark Memo, not Journal Partner. When updating docs or comments, prefer "Spark Memo" and "Memo section" over the old naming.

涉及 Spark Memo 发版、发布新版本或提交社区更新时，必须先读取 `.agents/skills/release-plugin/SKILL.md` 和 `docs/specs/release-workflow.md`，不得仅按通用提交 Skill 或 GitHub 工作流执行。
## 悬停提示
- 默认不新增重复按钮名称、完整标题或完整链接的悬停提示，不因控件只有图标就添加 `title` 或 `setTooltip()`。
- 保留无障碍名称、键盘操作、菜单文字、弹窗标题和必要错误说明，不能通过删除 `aria-label` 来消除提示。
- Spark Memo 的面板、设置页、弹窗和自身功能区入口标记 `jp-no-tooltip`，通过局部 `--no-tooltip` 禁用 Obsidian 自动生成的提示，不全局隐藏 `.tooltip`，不影响宿主或其他插件。
- 热力图格子的日期和统计详情、地图点的数量属于必要内容，继续保留。用户笔记自带的链接地址和 Markdown 内容不改写。
- 新增界面时同步覆盖此规则的回归测试，运行 `scripts/tooltip-policy.test.cjs` 和 `scripts/test-settings.cjs`。桌面与移动端使用同一规则。

## Build & Development Commands

```bash
# Install dependencies
npm install

# Local source review (does not replace community review)
npm run lint

# Development mode (watch and rebuild on save)
npm run dev

# Production build (type-check + minified bundle, no sourcemaps)
npm run build

# Deploy to local Obsidian vault (requires configured VAULT_PATH in deploy.sh)
npm run deploy
```

The build pipeline (`scripts/build.js`, esbuild-based):
- **TypeScript** type-checked via `tsc -noEmit` before every build
- **esbuild** bundles `src/main.ts` into CommonJS `main.js`
- External dependencies (`obsidian`, `@codemirror/*`) are excluded from the bundle — provided by Obsidian at runtime
- The `.wasm` binary loader remains configured for standalone unit tests of `src/webp-encoder.ts`; `src/main.ts` no longer imports or bundles `@jsquash/webp`
- Inline sourcemaps in dev, removed in production
- Output: `main.js` (plugin entry), `styles.css` (styles), `manifest.json` (metadata)

## Architecture

The source is split by concern under `src/`:

- **`main.ts`** — Plugin entry point. Registers the CodeMirror 6 editor extensions (timestamp decorations, read-only enforcement, Enter/Tab keymaps), the reading-view post-processor, the settings tab (`SparkMemoSettingTab`), and the quick-capture sidebar view.
- **`section.ts`** — Shared, Obsidian-light utilities used by both `main.ts` and `capture-view.ts`: the `SparkMemoSettings` interface + `DEFAULT_SETTINGS`, section/timestamp detection (`findSection`, `getTimestampRanges`), entry parsing (`parseJournalEntries`), and the read/write helpers for appending, deleting, and editing journal entries.
- **`capture-view.ts`** — The quick-capture sidebar (`JournalCaptureView`, ~4000 lines). A single `ItemView` with four tab panes:
  - **记录 (Capture)** — multi-line input, image/audio attachments, EXIF-based capture time/GPS confirmation, a continuous-scroll timeline of daily entries.
  - **搜索 (Search)** — lazy-loaded full-text search across all daily notes, plus a "random memo" surprise view.
  - **地点 (Locations)** — two views over entries carrying a `[name](geo:lat,lon)` tag: an offline world map (default) and a by-city list.
  - **统计 (Stats)** — renders the yearly heatmaps computed by `stats.ts`.
- **`stats.ts`** — Pure data layer for the stats tab (deliberately Obsidian-free so it can be unit-tested in isolation). Computes per-year and all-time word/entry/streak counts from raw section text; does not depend on `- HH:MM` formatting.
- `i18n.ts` resolves the plugin preference and translates UI strings through `locales/`. `languages.ts` is the single registry for supported locales, native names, host aliases, date/number formats and the one-language geocoding parameter. `currentLocale()` exposes the resolved plugin language.
- **`exif.ts`** — Minimal EXIF reader (no dependency) for JPEG capture time + GPS coordinates.
- **`geocode.ts`** — Reverse geocoding via OpenStreetMap Nominatim (free, rate-limited to ~1 req/s).
- **`map-view.ts`** — Pure geometry layer for the map view (Obsidian-free, like `stats.ts`): Web Mercator projection clipped to 78N..60S, single-pass greedy clustering in screen pixels (recomputed across 1x–6x zoom), dot sizing, non-overlapping zoomed place-label selection, and time-zone-derived initial longitude.
- **`land-data.ts`** — The bundled basemap: Natural Earth 1:50m land outline and major lakes (public domain), Douglas-Peucker simplified and pre-projected to an integer grid, emitted as compact SVG path strings. Generated offline and committed as data — no build-time dependency, no runtime network request, and no national borders (land/lakes/sea only).
- **`image-compression.ts`** — Pure native `canvas.toBlob` image compression helper: prefers WebP where natively supported and uses direct JPEG on iOS/unsupported engines (with white-background fill for PNG/WebP sources).
- **`webp-encoder.ts`** — Legacy WASM WebP encoder wrapper (`@jsquash/webp`), retained for standalone unit tests only and no longer imported by `capture-view.ts` or bundled into `main.js`.

### Key Design Patterns

**Scoped Rendering:** The plugin only affects a user-specified heading section (default: `## Memo`). All rendering and interaction happens within `findSection()` bounds, computed the same way in both the editor extensions and the capture sidebar.

**Dual-View Architecture (editor side):**
- **Editor View** (Source + Live-Preview): CodeMirror 6 `ViewPlugin` with decorations + a transaction filter for read-only enforcement.
- **Reading View**: A markdown post-processor walks the rendered DOM and wraps timestamps in `<span class="jp-timestamp">`.

Both share the same timestamp detection logic (`section.ts`) but render differently.

**CSS-Driven Styling:** Colors are stored in CSS custom properties (`--jp-ts-color`, `--jp-ts-bg`) applied via `applyCSSVariables()`. Settings changes dispatch a `forceUpdateEffect` to trigger decoration recomputation without reloading. (CSS class names still carry the `jp-` prefix from the original Journal Partner fork — this is internal naming only, not user-facing, and hasn't been renamed.)

**i18n:** All user-visible strings (settings tab, Notice toasts, capture sidebar UI) go through `t()` from `i18n.ts` rather than being hardcoded. When adding UI text, add matching keys and placeholders to every dictionary under `src/locales/`, rather than inlining visible strings. Dictionaries are checked against the English key type.

### Critical Functions

- **`findSection(doc, headingName, headingLevel)`** (`section.ts`) — Locates the character range of a heading section by parsing the document line-by-line. Returns `null` if not found.
- **`getTimestampRanges(doc, settings)`** (`section.ts`) — Character ranges for each timestamp in the target section.
- **`buildDecorations(doc, settings)`** (`section.ts`) — Builds the CM6 `DecorationSet` for timestamp badges.
- **`generateTimestamp()`** (`section.ts`) — Current time as `HH:MM`.
- **`t(key, vars?)`** (`i18n.ts`) — Translate a UI string for the current Obsidian language.

## File Structure

- **`src/main.ts`** — Plugin entry: editor extensions, reading-view processor, settings tab.
- **`src/section.ts`** — Settings type/defaults + section & timestamp utilities (shared).
- **`src/capture-view.ts`** — Quick-capture sidebar view (record / search / locations / stats).
- **`src/stats.ts`** — Pure stats computation (Obsidian-free).
- `src/i18n.ts`, `src/locales/`, `src/languages.ts`: translation lookup, typed dictionaries and shared language profiles.
- **`src/exif.ts`** — EXIF capture time + GPS reader.
- **`src/geocode.ts`** — Reverse geocoding (Nominatim).
- **`src/map-view.ts`** — Map projection, clustering, dot sizing (Obsidian-free).
- **`src/land-data.ts`** — Bundled world basemap path data.
- **`src/image-compression.ts`** — Native `canvas.toBlob` compression helper (WebP where supported, direct JPEG on iOS).
- **`src/webp-encoder.ts`** — Legacy WASM WebP encoder wrapper (standalone tests only, not bundled into `main.js`).
- **`main.js`** — Compiled output (generated by esbuild).
- **`styles.css`** — Plugin CSS.
- **`manifest.json`** — Obsidian plugin metadata (id: `spark-memo`).
- **`package.json`** — Dependencies: obsidian, @codemirror/{state,view}, obsidian-daily-notes-interface, @jsquash/webp, TypeScript, esbuild.
- **`tsconfig.json`** — TypeScript config (ES2018 target).
- **`esbuild.config.mjs`** / **`scripts/build.js`** — Build configuration.
- **`deploy.sh`** — Local development deploy script (hardcoded Obsidian vault path).

## Settings & Defaults

All settings are defined in `SparkMemoSettings` (`section.ts`) with defaults in `DEFAULT_SETTINGS`:

| Setting | Type | Default | Purpose |
|---|---|---|---|
| `targetHeading` | string | `"Memo"` | Heading text that activates the plugin |
| `headingLevel` | number | `2` | Heading level (1–6, representing # to ######) |
| `timestampPattern` | string | `\d{2}:\d{2}` | Regex for timestamp detection |
| `timestampColor` | string | `#7c3aed` | Timestamp text color |
| `timestampBgColor` | string | `#ede9fe` | Timestamp background color |
| `readonlyTimestamps` | boolean | `true` | Block editing of existing timestamps |
| `autoTimestamp` | boolean | `true` | Auto-insert on Enter in the Memo section |
| `sttEndpoint` / `sttApiKey` / `sttModel` / `sttLanguage` / `sttRealtime` | — | empty / empty / `whisper-1` / `zh` / `true` | Cloud speech-to-text config — currently unused; the settings-tab UI for these is commented out in `main.ts` (local recording only for now) |
| `recordingFolder` | string | `""` | Vault-relative folder for recordings (empty = Obsidian's attachment folder) |
| `imageFolder` | string | `""` | Vault-relative folder for pasted/uploaded images |
| `imageTimeCheck` | boolean | `true` | Prompt to use an image's EXIF time/GPS when it differs from now |
| `imageCompressionEnabled` | boolean | `true` | Compress images via native `canvas.toBlob` (WebP where supported, JPEG on iOS) before saving |
| `imageCompressionQuality` | number | `0.8` | Re-encode quality (0.1–1.0) |
| `imageCompressionMaxSize` | number | `1920` | Max long-edge size in pixels (0 = no limit) |

Settings are persisted via Obsidian's `this.saveData()` / `this.loadData()` API.

## Common Tasks

**Adding a new setting:**
1. Add the field to `SparkMemoSettings` in `section.ts`.
2. Add a default to `DEFAULT_SETTINGS`.
3. Add a `Setting` control in `SparkMemoSettingTab.display()` (`main.ts`), using `t()` for its name/description — add corresponding entries to every dictionary under `src/locales/`.
4. Call `this.plugin.saveSettings()` in the `onChange` callback.
5. Apply the effect (`refreshEditors()` if it affects decorations, `applyCSSVariables()` if it's a color).

**Adding new UI text:** Never hardcode a Chinese or English string in `main.ts` / `capture-view.ts`. Add the same key and `{{name}}` placeholders to every dictionary in `src/locales/`, then call `t('namespace.key', { ...vars })`. Keep the existing dot-namespace convention (`capture.*`, `search.*`, `location.*`, `stats.*`, `notice.*`, `settings.*`).

Adding a language must update these together in one change:
1. Register a complete profile in `src/languages.ts`: native name, Obsidian aliases, moment/number formats, calendar weekdays, large-number unit and a single geocoding request language.
2. Add a complete typed UI dictionary in `src/locales/` and register it in `i18n.ts`. Keep all keys and `{{name}}` placeholders aligned.
3. Keep the language menu derived from the registry. Verify following Obsidian, manual selection, saved settings, calendar and stats without modifying global Obsidian/moment language.
4. Verify district-only geocoding, per-language persistent cache, existing cache compatibility and one language per user-triggered request. Do not automatically query or rewrite historical memos.
5. Update the i18n/settings/locations specs. Run `node --test scripts/languages.test.cjs scripts/test-settings.cjs scripts/geocode.test.cjs`, type-check and build. Do not deploy or reload without separate authorization.

**Modifying timestamp detection:**
- Edit the regex pattern in `getTimestampRanges()` (`section.ts`), or make it configurable via settings (already is, via `timestampPattern`).
- Test with various line formats: `- 06:42 ...`, `* 07:31 ...`, `+ 08:10 ...`, or non-list text starting with a timestamp.

**Changing styles:**
- Edit `styles.css` — no rebuild needed for CSS changes in development.
- Use CSS custom properties for values that change via settings.

**Testing locally:**
- Run `npm run deploy` to build and copy to the configured Obsidian vault.
- Reload the plugin in Obsidian (Cmd+P → "Reload app without saving"), or use the project's `obsidian-deploy` skill, which reloads via the Obsidian CLI automatically.
- Changes are immediately visible; no restart needed.

## Known Implementation Details

- **Line-based timestamp detection:** Pattern matching happens per-line, not globally. A list marker is required on the current line for a timestamp to be detected at line start.
- **DOM mutation in reading view:** Uses `TreeWalker` to find text nodes, then replaces them — preserves existing DOM structure (links, bold text, etc.) within the paragraph.
- **ESBuild externals:** CodeMirror and Obsidian are excluded from the bundle — provided by Obsidian at runtime.
- **Internal `jp-` naming:** CSS classes, some internal type names (`JournalEntry`), and function names (`appendToJournalSection`, `JournalCaptureView`) still carry the original Journal Partner naming. This is intentionally left as-is — it's not user-facing, and a full rename would be a large, purely cosmetic refactor with no functional benefit.
- **i18n locale detection:** `i18n.ts` uses Obsidian's `getLanguage()` (added in Obsidian 1.8.7); on older Obsidian versions where it isn't available, it falls back to `moment.locale()`, then defaults to English.

## 手机和平板的长按菜单
- 手机和 iPad 上，已有选项菜单的对象按住不动约 500 毫秒即弹出菜单，无需松手；同一次手势不得重复打开菜单。
- 短按保留原有行为。滑动、滚动、手势取消、多指触摸、窗口失焦或对象销毁时，取消待触发的长按；链接、按钮、输入框和正在编辑的文字保留自身操作。
- 已开始拖动时取消菜单；菜单弹出后，同一次手势不再启动拖动。已有明确约定的特殊长按操作保留，例如 Doings「＋」按钮。
- 菜单打开期间，对应对象持续显示浅色底和细描边，松手后仍保留；高亮不改变对象的位置、尺寸和原有内容。
- 同一窗口只突出当前菜单的操作对象。切换对象时清除旧高亮，菜单关闭或页面销毁时清除当前高亮。
- 松手后的延迟点击不得误开详情、触发菜单项或立即关闭菜单；用户下一次主动点击应正常响应。
- 点击菜单外部时只关闭菜单，不触发背后的内容；关闭菜单后恢复正常操作。
- 验证需覆盖手机与 iPad、深浅色、滑动与拖动、松手防误触和关闭清理；独立预览通过与实机验证分别报告。
