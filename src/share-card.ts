/**
 * Pure layout and Canvas 2D rendering utilities for Spark Memo share cards.
 * Kept free of Obsidian imports so parsing, wrapping, grid geometry, and
 * rendering logic can be unit-tested in Node.
 */

import type { Locale } from './languages';
import {
  TAG_TOKEN_RE,
  extractAudioEmbeds,
  extractFileEmbeds,
  extractImageEmbeds,
  stripAttachmentEmbeds,
} from './section';
import { extractThreadMetadata } from './threads';

export const SHARE_CARD_THEMES = ['paper', 'minimal', 'dark', 'gradient'] as const;
export type ShareCardThemeId = (typeof SHARE_CARD_THEMES)[number];

export interface ShareCardOptions {
  theme: ShareCardThemeId;
  showTime: boolean;
  showLocation: boolean;
  showWatermark: boolean;
}

export interface ShareCardLocation {
  name: string;
  latitude: number;
  longitude: number;
}

export interface ShareCardImageRef {
  src: string;
  kind: 'vault' | 'external';
  alt?: string;
}

export type ShareCardRunKind = 'text' | 'bold' | 'italic' | 'bold-italic' | 'code' | 'tag' | 'link' | 'highlight' | 'strike';

export interface ShareCardInlineRun {
  text: string;
  kind: ShareCardRunKind;
}

export type ShareCardBlock =
  | { type: 'paragraph'; runs: ShareCardInlineRun[] }
  | { type: 'quote'; runs: ShareCardInlineRun[] }
  | { type: 'heading'; level: number; runs: ShareCardInlineRun[] }
  | { type: 'list'; marker: string; runs: ShareCardInlineRun[]; indent: number }
  | { type: 'code'; lines: string[] }
  | { type: 'divider' };

export interface PreparedShareCardContent {
  blocks: ShareCardBlock[];
  location: ShareCardLocation | null;
  images: ShareCardImageRef[];
  audioCount: number;
  fileNames: string[];
}

export interface LoadedShareImage {
  source: CanvasImageSource;
  width: number;
  height: number;
}

export interface ShareCardLabels {
  audioLabel: string;
  emptyLabel: string;
  watermark: string;
}

export interface ShareCardDateParts {
  day: string;
  monthYearWeekday: string;
}

export interface ShareCardRenderInput {
  dateLabel: string;
  dateParts?: ShareCardDateParts;
  timestamp: string;
  content: PreparedShareCardContent;
  images: LoadedShareImage[];
  options: ShareCardOptions;
  accentColor: string;
  labels: ShareCardLabels;
}

export interface PhotoGridSlot {
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
  overflowCount: number;
}

export interface WrappedRunSegment {
  text: string;
  kind: ShareCardRunKind;
  width: number;
}

export interface WrappedLine {
  segments: WrappedRunSegment[];
  width: number;
}

export interface CanvasLike {
  width: number;
  height: number;
  getContext(contextId: '2d'): CanvasRenderingContext2D | null;
}

const LOCATION_TAG_RE = /\[([^\]]*)\]\(geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)/;
const MD_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const FENCE_OPEN_RE = /^\s*(```|~~~)/;
const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;
const TASK_LIST_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const UNORDERED_LIST_RE = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED_LIST_RE = /^(\s*)(\d+[.)])\s+(.*)$/;
const HR_HYPHEN_RE = /^ {0,3}(?:-[ \t]*){3,}$/;
const HR_OTHER_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const ASCII_WORD_RE = /[A-Za-z0-9]/;
const HEX_COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const NO_LINE_START_RE = /^[，。！？、：；）】」』》.,!?;:)\]]$/;
const ESCAPABLE_MD_RE = /[\\`*_{}[\]()#+\-.!~|<>]/;
const BARE_URL_RE = /^https?:\/\/[^\s<>()]+/i;
const BR_TAG_RE = /^<br\s*\/?>/i;

const LOGICAL_WIDTH = 520;
const MIN_CARD_HEIGHT = 240;
const MAX_CANVAS_PIXELS = 14_000_000;
const MAX_CANVAS_HEIGHT = 7800;

interface RGB {
  r: number;
  g: number;
  b: number;
}

interface ShareCardThemePalette {
  /** Whether the card floats inside a decorative outer frame (gradient) or fills edge-to-edge. */
  framed: boolean;
  outerPadX: number;
  outerPadY: number;
  cardPadX: number;
  cardPadTop: number;
  cardPadBottom: number;
  cardRadius: number;
  canvasStops: readonly [string, string] | readonly [string, string, string];
  glowTopLeft?: string;
  glowBottomRight?: string;
  cardBg: string;
  cardBorder: string;
  insetFrame?: string;
  cardShadow: string;
  cardShadowBlur: number;
  cardShadowOffsetY: number;
  text: string;
  muted: string;
  divider: string;
  accent: string;
  accentSoft: string;
  pillBorder: string;
  highlightBg: string;
  quoteBg: string;
  quoteBorder: string;
  codeBg: string;
  codeBorder: string;
  codeText: string;
  imageBorder: string;
  fontBody: string;
  fontBodyWeight: number;
  fontHeading: string;
  fontCode: string;
}

const SANS_FONT = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Hiragino Sans", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
const MONO_FONT = '"SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
const WEEKDAYS_ZH_TW = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'] as const;
const WEEKDAYS_JA = ['日', '月', '火', '水', '木', '金', '土'] as const;
const WEEKDAYS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export function isShareCardThemeId(value: unknown): value is ShareCardThemeId {
  return typeof value === 'string' && (SHARE_CARD_THEMES as readonly string[]).includes(value);
}

function parseHexColor(color: string, fallback: string): RGB {
  const raw = HEX_COLOR_RE.test(color) ? color : fallback;
  const hex = raw.slice(1);
  if (hex.length === 3) {
    return {
      r: parseInt(hex[0] + hex[0], 16),
      g: parseInt(hex[1] + hex[1], 16),
      b: parseInt(hex[2] + hex[2], 16),
    };
  }
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  };
}

function rgba(color: string, alpha: number, fallback = '#7c3aed'): string {
  const { r, g, b } = parseHexColor(color, fallback);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function getThemePalette(theme: ShareCardThemeId, accentInput: string): ShareCardThemePalette {
  const accent = HEX_COLOR_RE.test(accentInput) ? accentInput : '#7c3aed';
  if (theme === 'paper') {
    return {
      framed: false,
      outerPadX: 0,
      outerPadY: 0,
      cardPadX: 40,
      cardPadTop: 38,
      cardPadBottom: 30,
      cardRadius: 0,
      canvasStops: ['#FAF6EE', '#F3ECE0'],
      cardBg: '#FAF6EE',
      cardBorder: 'transparent',
      insetFrame: 'rgba(154, 125, 92, 0.22)',
      cardShadow: 'transparent',
      cardShadowBlur: 0,
      cardShadowOffsetY: 0,
      text: '#2B2118',
      muted: '#82715F',
      divider: 'rgba(145, 118, 88, 0.20)',
      accent: '#9E5B2D',
      accentSoft: 'rgba(158, 91, 45, 0.10)',
      pillBorder: 'rgba(158, 91, 45, 0.20)',
      highlightBg: 'rgba(234, 179, 8, 0.22)',
      quoteBg: 'rgba(158, 91, 45, 0.06)',
      quoteBorder: '#C48A5A',
      codeBg: 'rgba(110, 92, 72, 0.08)',
      codeBorder: 'rgba(110, 92, 72, 0.14)',
      codeText: '#3E3225',
      imageBorder: 'rgba(66, 51, 32, 0.08)',
      fontBody: SANS_FONT,
      fontBodyWeight: 400,
      fontHeading: SANS_FONT,
      fontCode: MONO_FONT,
    };
  }
  if (theme === 'dark') {
    return {
      framed: false,
      outerPadX: 0,
      outerPadY: 0,
      cardPadX: 38,
      cardPadTop: 38,
      cardPadBottom: 30,
      cardRadius: 0,
      canvasStops: ['#141720', '#1A1E2A'],
      glowTopLeft: 'rgba(139, 92, 246, 0.14)',
      glowBottomRight: 'rgba(56, 189, 248, 0.08)',
      cardBg: 'transparent',
      cardBorder: 'transparent',
      cardShadow: 'transparent',
      cardShadowBlur: 0,
      cardShadowOffsetY: 0,
      text: '#ECEFF5',
      muted: '#8E9BB0',
      divider: 'rgba(255, 255, 255, 0.09)',
      accent: '#B794F6',
      accentSoft: 'rgba(183, 148, 246, 0.15)',
      pillBorder: 'rgba(183, 148, 246, 0.26)',
      highlightBg: 'rgba(250, 204, 21, 0.20)',
      quoteBg: 'rgba(255, 255, 255, 0.04)',
      quoteBorder: '#B794F6',
      codeBg: 'rgba(255, 255, 255, 0.06)',
      codeBorder: 'rgba(255, 255, 255, 0.10)',
      codeText: '#E2E8F0',
      imageBorder: 'rgba(255, 255, 255, 0.10)',
      fontBody: SANS_FONT,
      fontBodyWeight: 400,
      fontHeading: SANS_FONT,
      fontCode: MONO_FONT,
    };
  }
  if (theme === 'gradient') {
    return {
      framed: true,
      outerPadX: 26,
      outerPadY: 26,
      cardPadX: 30,
      cardPadTop: 30,
      cardPadBottom: 24,
      cardRadius: 20,
      canvasStops: ['#E6DFFE', '#FDE7F3', '#FFF2DC'],
      glowTopLeft: 'rgba(255, 255, 255, 0.62)',
      glowBottomRight: 'rgba(255, 255, 255, 0.42)',
      cardBg: 'rgba(255, 255, 255, 0.94)',
      cardBorder: 'rgba(255, 255, 255, 0.90)',
      cardShadow: 'rgba(88, 56, 158, 0.12)',
      cardShadowBlur: 28,
      cardShadowOffsetY: 12,
      text: '#1E1B2E',
      muted: '#6E6784',
      divider: 'rgba(110, 103, 132, 0.15)',
      accent,
      accentSoft: rgba(accent, 0.10),
      pillBorder: rgba(accent, 0.20),
      highlightBg: 'rgba(254, 240, 138, 0.65)',
      quoteBg: rgba(accent, 0.05),
      quoteBorder: rgba(accent, 0.55),
      codeBg: 'rgba(30, 27, 46, 0.05)',
      codeBorder: 'rgba(30, 27, 46, 0.09)',
      codeText: '#2E2942',
      imageBorder: 'rgba(30, 27, 46, 0.07)',
      fontBody: SANS_FONT,
      fontBodyWeight: 400,
      fontHeading: SANS_FONT,
      fontCode: MONO_FONT,
    };
  }
  return {
    framed: false,
    outerPadX: 0,
    outerPadY: 0,
    cardPadX: 38,
    cardPadTop: 38,
    cardPadBottom: 30,
    cardRadius: 0,
    canvasStops: ['#FFFFFF', '#FAFAFC'],
    cardBg: 'transparent',
    cardBorder: 'transparent',
    cardShadow: 'transparent',
    cardShadowBlur: 0,
    cardShadowOffsetY: 0,
    text: '#18181B',
    muted: '#71717A',
    divider: 'rgba(24, 24, 27, 0.08)',
    accent,
    accentSoft: rgba(accent, 0.09),
    pillBorder: rgba(accent, 0.18),
    highlightBg: 'rgba(254, 240, 138, 0.65)',
    quoteBg: 'rgba(24, 24, 27, 0.03)',
    quoteBorder: rgba(accent, 0.55),
    codeBg: 'rgba(24, 24, 27, 0.045)',
    codeBorder: 'rgba(24, 24, 27, 0.08)',
    codeText: '#27272A',
    imageBorder: 'rgba(24, 24, 27, 0.06)',
    fontBody: SANS_FONT,
    fontBodyWeight: 400,
    fontHeading: SANS_FONT,
    fontCode: MONO_FONT,
  };
}

/**
 * Strips HTML comments (`<!-- ... -->`) and Obsidian comments (`%% ... %%`)
 * outside fenced code blocks and inline code spans, matching Obsidian's
 * rendered reading view.
 */
export function stripHiddenComments(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let inFence: string | null = null;
  let inHtmlComment = false;
  let inObsidianComment = false;

  for (const raw of lines) {
    if (!inHtmlComment && !inObsidianComment) {
      const fence = FENCE_OPEN_RE.exec(raw);
      if (fence) {
        if (!inFence) inFence = fence[1];
        else if (raw.trimStart().startsWith(inFence)) inFence = null;
        out.push(raw);
        continue;
      }
      if (inFence) {
        out.push(raw);
        continue;
      }
    }

    const wasBlank = raw.trim().length === 0;
    let i = 0;
    let inInlineCode = false;
    let acc = '';
    let removedAny = false;

    while (i < raw.length) {
      if (inHtmlComment) {
        const end = raw.indexOf('-->', i);
        if (end === -1) {
          removedAny = true;
          i = raw.length;
        } else {
          removedAny = true;
          inHtmlComment = false;
          i = end + 3;
        }
        continue;
      }
      if (inObsidianComment) {
        const end = raw.indexOf('%%', i);
        if (end === -1) {
          removedAny = true;
          i = raw.length;
        } else {
          removedAny = true;
          inObsidianComment = false;
          i = end + 2;
        }
        continue;
      }

      if (raw[i] === '`') {
        inInlineCode = !inInlineCode;
        acc += raw[i];
        i += 1;
        continue;
      }

      if (!inInlineCode && raw.startsWith('<!--', i)) {
        inHtmlComment = true;
        removedAny = true;
        i += 4;
        continue;
      }

      if (!inInlineCode && raw.startsWith('%%', i)) {
        inObsidianComment = true;
        removedAny = true;
        i += 2;
        continue;
      }

      acc += raw[i];
      i += 1;
    }

    const cleaned = removedAny ? acc.replace(/\s+$/, '') : acc;
    if (cleaned.trim().length === 0) {
      if (!wasBlank) continue;
      if (out.length === 0 || out[out.length - 1] === '') continue;
      out.push('');
      continue;
    }
    out.push(cleaned);
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

/** Extracts and removes the first `[Name](geo:lat,lon)` tag from entry text. */
export function extractShareLocationTag(text: string): { text: string; location: ShareCardLocation | null } {
  const match = LOCATION_TAG_RE.exec(text);
  if (!match) return { text, location: null };
  const location: ShareCardLocation = {
    name: match[1].trim(),
    latitude: Number(match[2]),
    longitude: Number(match[3]),
  };
  const next = text.slice(0, match.index) + text.slice(match.index + match[0].length);
  return { text: next, location };
}

function fileBaseName(filePath: string): string {
  const cleaned = filePath.replace(/\\/g, '/');
  const slash = cleaned.lastIndexOf('/');
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
}

function shortenUrlLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.replace(/^www\./i, '') || rawUrl;
  } catch {
    return rawUrl;
  }
}

function stripMarkdownImages(text: string): string {
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const wasBlank = raw.trim().length === 0;
    const stripped = raw
      .replace(MD_IMAGE_RE, (full, _alt: string, url: string) => (url.startsWith('geo:') ? full : ''))
      .replace(/\s+$/, '');
    if (stripped.trim().length === 0) {
      if (!wasBlank) continue;
      if (out.length === 0) continue;
      if (out[out.length - 1] === '') continue;
      out.push('');
      continue;
    }
    out.push(stripped);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

function pushRun(runs: ShareCardInlineRun[], text: string, kind: ShareCardRunKind): void {
  if (!text) return;
  const prev = runs[runs.length - 1];
  if (prev && prev.kind === kind && kind !== 'tag') {
    prev.text += text;
    return;
  }
  runs.push({ text, kind });
}

function parsePlainSegmentWithTags(runs: ShareCardInlineRun[], text: string): void {
  if (!text) return;
  TAG_TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TAG_TOKEN_RE.exec(text)) !== null) {
    const boundary = match[1];
    const rawTag = match[2];
    const hashStart = match.index + boundary.length;
    if (/^\p{N}+$/u.test(rawTag)) {
      continue;
    }
    if (hashStart > lastIndex) {
      pushRun(runs, text.slice(lastIndex, hashStart), 'text');
    }
    pushRun(runs, `#${rawTag}`, 'tag');
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    pushRun(runs, text.slice(lastIndex), 'text');
  }
}

/**
 * Parses inline markdown (backslash escapes, inline code, bold, italic,
 * highlight, strikethrough, wikilinks, links, bare URLs, tags) into flat
 * styled runs ready for canvas measurement and rendering.
 */
export function parseInlineRuns(text: string): ShareCardInlineRun[] {
  const runs: ShareCardInlineRun[] = [];
  let i = 0;
  let plain = '';

  const flushPlain = () => {
    if (!plain) return;
    parsePlainSegmentWithTags(runs, plain);
    plain = '';
  };

  while (i < text.length) {
    // Markdown backslash escape e.g. `feat\(locations\)` -> `feat(locations)`
    if (text[i] === '\\' && i + 1 < text.length && ESCAPABLE_MD_RE.test(text[i + 1])) {
      plain += text[i + 1];
      i += 2;
      continue;
    }

    // Inline <br> line break
    if (text[i] === '<') {
      const br = BR_TAG_RE.exec(text.slice(i));
      if (br) {
        plain += '\n';
        i += br[0].length;
        continue;
      }
    }

    // Inline code
    if (text[i] === '`') {
      const close = text.indexOf('`', i + 1);
      if (close > i + 1) {
        flushPlain();
        pushRun(runs, text.slice(i + 1, close), 'code');
        i = close + 1;
        continue;
      }
    }

    // Wikilink [[Note|Alias]] or [[Note#Heading]]
    if (text[i] === '[' && text[i + 1] === '[') {
      const close = text.indexOf(']]', i + 2);
      if (close > i + 2) {
        flushPlain();
        const inner = text.slice(i + 2, close);
        const pipe = inner.indexOf('|');
        const alias = pipe >= 0 ? inner.slice(pipe + 1).trim() : '';
        let display = alias;
        if (!display) {
          const target = (pipe >= 0 ? inner.slice(0, pipe) : inner).trim();
          const hash = target.indexOf('#');
          display = hash >= 0 ? (target.slice(0, hash).trim() || target.slice(hash + 1).trim()) : target;
          const slash = display.lastIndexOf('/');
          if (slash >= 0) display = display.slice(slash + 1);
          display = display.replace(/\.(?:md|canvas|base|remix)$/i, '');
        }
        pushRun(runs, display.trim(), 'link');
        i = close + 2;
        continue;
      }
    }

    // Markdown link [label](url)
    if (text[i] === '[' && (i === 0 || text[i - 1] !== '!')) {
      const closeBracket = text.indexOf(']', i + 1);
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          flushPlain();
          const label = text.slice(i + 1, closeBracket);
          pushRun(runs, label, 'link');
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bare HTTP(S) URL shortened to hostname (matches timeline shortenBareLinks)
    if ((text[i] === 'h' || text[i] === 'H') && (i === 0 || /\s/.test(text[i - 1]))) {
      const urlMatch = BARE_URL_RE.exec(text.slice(i));
      if (urlMatch) {
        let rawUrl = urlMatch[0];
        const trailingPunct = rawUrl.match(/[.,!?;:)\]]+$/);
        if (trailingPunct) rawUrl = rawUrl.slice(0, -trailingPunct[0].length);
        flushPlain();
        pushRun(runs, shortenUrlLabel(rawUrl), 'link');
        i += rawUrl.length;
        continue;
      }
    }

    // Highlight ==...==
    if (text[i] === '=' && text[i + 1] === '=') {
      const close = text.indexOf('==', i + 2);
      if (close > i + 2) {
        flushPlain();
        pushRun(runs, text.slice(i + 2, close), 'highlight');
        i = close + 2;
        continue;
      }
    }

    // Strikethrough ~~...~~
    if (text[i] === '~' && text[i + 1] === '~') {
      const close = text.indexOf('~~', i + 2);
      if (close > i + 2) {
        flushPlain();
        pushRun(runs, text.slice(i + 2, close), 'strike');
        i = close + 2;
        continue;
      }
    }

    // Bold-italic / Bold / Italic runs (* or _): consume whole underscore run when ASCII-word-adjacent
    if (text[i] === '_' || text[i] === '*') {
      const ch = text[i];
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === ch) runEnd += 1;
      const runLen = runEnd - i;

      if (ch === '_' && i > 0 && ASCII_WORD_RE.test(text[i - 1])) {
        plain += text.slice(i, runEnd);
        i = runEnd;
        continue;
      }

      if (runLen >= 3) {
        if (i + 3 < text.length && !/\s/.test(text[i + 3])) {
          const delim = ch.repeat(3);
          let search = i + 3;
          let close = -1;
          while (search <= text.length - 3) {
            const hit = text.indexOf(delim, search);
            if (hit === -1) break;
            const afterOk = ch !== '_' || hit + 3 >= text.length || !ASCII_WORD_RE.test(text[hit + 3]);
            if (hit > i + 3 && !/\s/.test(text[hit - 1]) && afterOk) {
              close = hit;
              break;
            }
            search = hit + 1;
          }
          if (close > i + 3) {
            flushPlain();
            pushRun(runs, text.slice(i + 3, close), 'bold-italic');
            i = close + 3;
            continue;
          }
        }
      }

      if (runLen >= 2) {
        const delim = ch.repeat(2);
        let search = i + 2;
        let close = -1;
        while (search <= text.length - 2) {
          const hit = text.indexOf(delim, search);
          if (hit === -1) break;
          const afterOk = ch !== '_' || hit + 2 >= text.length || !ASCII_WORD_RE.test(text[hit + 2]);
          if (hit > i + 2 && afterOk) {
            close = hit;
            break;
          }
          search = hit + 1;
        }
        if (close > i + 2) {
          flushPlain();
          pushRun(runs, text.slice(i + 2, close), 'bold');
          i = close + 2;
          continue;
        }
      }

      if (runLen === 1 && i + 1 < text.length && !/\s/.test(text[i + 1])) {
        let search = i + 1;
        let close = -1;
        while (search < text.length) {
          const hit = text.indexOf(ch, search);
          if (hit === -1) break;
          const afterOk = ch !== '_' || hit + 1 >= text.length || !ASCII_WORD_RE.test(text[hit + 1]);
          if (hit > i + 1 && !/\s/.test(text[hit - 1]) && afterOk) {
            close = hit;
            break;
          }
          search = hit + 1;
        }
        if (close > i + 1) {
          flushPlain();
          pushRun(runs, text.slice(i + 1, close), 'italic');
          i = close + 1;
          continue;
        }
      }

      plain += text.slice(i, runEnd);
      i = runEnd;
      continue;
    }

    plain += text[i];
    i += 1;
  }

  flushPlain();
  return runs;
}

function isHorizontalRuleLine(lines: string[], idx: number, prevWasFenceClose: boolean): boolean {
  const line = lines[idx];
  if (HR_OTHER_RE.test(line)) return true;
  if (!HR_HYPHEN_RE.test(line)) return false;
  if (idx === 0 || prevWasFenceClose) return true;
  const prev = lines[idx - 1];
  if (prev.trim().length === 0) return true;
  if (HEADING_RE.test(prev) || QUOTE_RE.test(prev) || TASK_LIST_RE.test(prev) || UNORDERED_LIST_RE.test(prev) || ORDERED_LIST_RE.test(prev)) {
    return true;
  }
  if (HR_OTHER_RE.test(prev) || HR_HYPHEN_RE.test(prev)) {
    return isHorizontalRuleLine(lines, idx - 1, false);
  }
  return false;
}

function parseBodyBlocks(bodyText: string): ShareCardBlock[] {
  const blocks: ShareCardBlock[] = [];
  const lines = bodyText.split('\n');
  let i = 0;
  let lastWasFenceClose = false;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().length === 0) {
      lastWasFenceClose = false;
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = FENCE_OPEN_RE.exec(line);
    if (fence) {
      const marker = fence[1];
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trimStart().startsWith(marker)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      lastWasFenceClose = i < lines.length;
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lines: codeLines.length > 0 ? codeLines : [''] });
      continue;
    }

    // Horizontal rule (avoid misclassifying setext H2 underline right after paragraph text)
    if (isHorizontalRuleLine(lines, i, lastWasFenceClose)) {
      lastWasFenceClose = false;
      blocks.push({ type: 'divider' });
      i += 1;
      continue;
    }
    lastWasFenceClose = false;

    // Heading
    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, runs: parseInlineRuns(heading[2].trim()) });
      i += 1;
      continue;
    }

    // Quote block (merge consecutive quote lines)
    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const q = QUOTE_RE.exec(lines[i]);
        if (!q) break;
        quoteLines.push(q[1]);
        i += 1;
      }
      blocks.push({ type: 'quote', runs: parseInlineRuns(quoteLines.join('\n')) });
      continue;
    }

    // Task / unordered / ordered list item
    const task = TASK_LIST_RE.exec(line);
    if (task) {
      const indent = Math.min(2, Math.floor(task[1].length / 2));
      const checked = task[2].toLowerCase() === 'x';
      blocks.push({ type: 'list', marker: checked ? '☑' : '☐', runs: parseInlineRuns(task[3]), indent });
      i += 1;
      continue;
    }

    const bullet = UNORDERED_LIST_RE.exec(line);
    if (bullet) {
      const indent = Math.min(2, Math.floor(bullet[1].length / 2));
      blocks.push({ type: 'list', marker: '•', runs: parseInlineRuns(bullet[2]), indent });
      i += 1;
      continue;
    }

    const ordered = ORDERED_LIST_RE.exec(line);
    if (ordered) {
      const indent = Math.min(2, Math.floor(ordered[1].length / 2));
      blocks.push({ type: 'list', marker: ordered[2], runs: parseInlineRuns(ordered[3]), indent });
      i += 1;
      continue;
    }

    // Paragraph (preserve soft line breaks inside the same paragraph)
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      if (
        next.trim().length === 0 ||
        FENCE_OPEN_RE.test(next) ||
        HR_OTHER_RE.test(next) ||
        HEADING_RE.test(next) ||
        QUOTE_RE.test(next) ||
        TASK_LIST_RE.test(next) ||
        UNORDERED_LIST_RE.test(next) ||
        ORDERED_LIST_RE.test(next)
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    blocks.push({ type: 'paragraph', runs: parseInlineRuns(paraLines.join('\n')) });
  }

  return blocks;
}

/** Strips internal memo syntax, hidden comments, and prepares structured blocks, images, location, and attachments. */
export function prepareShareCardContent(rawText: string): PreparedShareCardContent {
  const withoutComments = stripHiddenComments(rawText);
  const withoutThread = extractThreadMetadata(withoutComments).cleanText;
  const { text: withoutLocation, location } = extractShareLocationTag(withoutThread);

  const images: ShareCardImageRef[] = [];
  const seenSrc = new Set<string>();
  const addImage = (ref: ShareCardImageRef) => {
    const key = ref.src.trim();
    if (!key || seenSrc.has(key)) return;
    seenSrc.add(key);
    images.push({ ...ref, src: key });
  };

  for (const path of extractImageEmbeds(withoutLocation)) {
    addImage({ src: path, kind: 'vault' });
  }

  MD_IMAGE_RE.lastIndex = 0;
  let mdImg: RegExpExecArray | null;
  while ((mdImg = MD_IMAGE_RE.exec(withoutLocation)) !== null) {
    const alt = mdImg[1].trim();
    const rawUrl = mdImg[2].trim();
    if (!rawUrl || rawUrl.startsWith('geo:')) continue;
    const isExternal = /^https?:\/\//i.test(rawUrl) || rawUrl.startsWith('data:');
    addImage({ src: rawUrl, kind: isExternal ? 'external' : 'vault', alt: alt || undefined });
  }

  const audioCount = extractAudioEmbeds(withoutLocation).length;
  const fileNames = extractFileEmbeds(withoutLocation).map(fileBaseName);

  const stripped = stripMarkdownImages(stripAttachmentEmbeds(withoutLocation));
  const blocks = parseBodyBlocks(stripped);

  return { blocks, location, images, audioCount, fileNames };
}

/** Formats the memo's date with a natural localized weekday. */
export function formatShareCardDate(date: Date, locale: Locale): string {
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  const dow = date.getDay();

  if (locale === 'zh') {
    return `${year}年${month + 1}月${day}日 ${WEEKDAYS_ZH[dow]}`;
  }
  if (locale === 'zh-TW') {
    return `${year}年${month + 1}月${day}日 ${WEEKDAYS_ZH_TW[dow]}`;
  }
  if (locale === 'ja') {
    return `${year}年${month + 1}月${day}日（${WEEKDAYS_JA[dow]}）`;
  }
  return `${MONTHS_EN[month]} ${day}, ${year} · ${WEEKDAYS_EN[dow]}`;
}

/** Formats editorial calendar header parts (day number + month/year/weekday). */
export function formatShareCardDateParts(date: Date, locale: Locale): ShareCardDateParts {
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = String(date.getDate()).padStart(2, '0');
  const dow = date.getDay();

  if (locale === 'zh') {
    return { day, monthYearWeekday: `${year}年${month + 1}月 · ${WEEKDAYS_ZH[dow]}` };
  }
  if (locale === 'zh-TW') {
    return { day, monthYearWeekday: `${year}年${month + 1}月 · ${WEEKDAYS_ZH_TW[dow]}` };
  }
  if (locale === 'ja') {
    return { day, monthYearWeekday: `${year}年${month + 1}月 · ${WEEKDAYS_JA[dow]}` };
  }
  return { day, monthYearWeekday: `${MONTHS_EN[month]} ${year} · ${WEEKDAYS_EN[dow]}` };
}

/** Builds a clean download filename such as `spark-memo-2026-12-26-2043.png`. */
export function buildShareCardFileName(dateStr: string, timestamp: string): string {
  const safeDate = dateStr.replace(/[^0-9-]/g, '') || 'memo';
  const safeTime = timestamp.replace(/[^0-9]/g, '') || '0000';
  return `spark-memo-${safeDate}-${safeTime}.png`;
}

/** Splits text into user-perceived grapheme clusters so Emoji sequences are never split. */
export function segmentGraphemes(text: string): string[] {
  if (!text) return [];
  const intlObj = Intl as unknown as {
    Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => {
      segment(input: string): Iterable<{ segment: string }>;
    };
  };
  if (typeof intlObj.Segmenter === 'function') {
    const segmenter = new intlObj.Segmenter(undefined, { granularity: 'grapheme' });
    return Array.from(segmenter.segment(text), part => part.segment);
  }
  return Array.from(text);
}

interface AtomicToken {
  text: string;
  kind: ShareCardRunKind;
  newline?: boolean;
  isAsciiWord?: boolean;
  atomicPill?: boolean;
}

function tokenizeRuns(runs: ShareCardInlineRun[]): AtomicToken[] {
  const tokens: AtomicToken[] = [];
  for (const run of runs) {
    if (run.kind === 'tag') {
      tokens.push({ text: run.text, kind: 'tag', atomicPill: true });
      continue;
    }
    const lines = run.text.split('\n');
    for (let li = 0; li < lines.length; li++) {
      if (li > 0) tokens.push({ text: '', kind: run.kind, newline: true });
      const segment = lines[li];
      if (!segment) continue;
      const parts = segment.match(/[A-Za-z0-9._:/?&=+#%-]+|\s+|[^A-Za-z0-9._:/?&=+#%\s-]+/gu) ?? [];
      for (const part of parts) {
        if (/^[A-Za-z0-9._:/?&=+#%-]+$/.test(part)) {
          tokens.push({ text: part, kind: run.kind, isAsciiWord: true });
        } else if (/^\s+$/.test(part)) {
          tokens.push({ text: part, kind: run.kind });
        } else {
          for (const grapheme of segmentGraphemes(part)) {
            tokens.push({ text: grapheme, kind: run.kind });
          }
        }
      }
    }
  }
  return tokens;
}

function appendSegment(line: WrappedLine, text: string, kind: ShareCardRunKind, width: number): void {
  const prev = line.segments[line.segments.length - 1];
  if (prev && prev.kind === kind && kind !== 'tag') {
    prev.text += text;
    prev.width += width;
  } else {
    line.segments.push({ text, kind, width });
  }
  line.width += width;
}

function popLastGrapheme(line: WrappedLine, measure: (text: string, kind: ShareCardRunKind) => number): { text: string; kind: ShareCardRunKind; width: number } | null {
  const last = line.segments[line.segments.length - 1];
  if (!last || last.kind === 'tag') return null;
  const graphemes = segmentGraphemes(last.text);
  if (graphemes.length === 0) return null;
  const popped = graphemes.pop();
  if (!popped) return null;
  const remaining = graphemes.join('');
  if (remaining.length === 0) {
    line.segments.pop();
  } else {
    last.text = remaining;
    last.width = measure(remaining, last.kind);
  }
  const poppedWidth = measure(popped, last.kind);
  line.width = line.segments.reduce((sum, seg) => sum + seg.width, 0);
  return { text: popped, kind: last.kind, width: poppedWidth };
}

/**
 * Wraps styled inline runs within `maxWidth`, breaking long ASCII words/URLs
 * safely by grapheme and pulling a preceding character when a punctuation mark
 * would otherwise start a new line alone.
 */
export function wrapInlineRuns(
  runs: ShareCardInlineRun[],
  maxWidth: number,
  measure: (text: string, kind: ShareCardRunKind) => number,
): WrappedLine[] {
  const safeMax = Math.max(24, maxWidth);
  const tokens = tokenizeRuns(runs);
  const lines: WrappedLine[] = [];
  let current: WrappedLine = { segments: [], width: 0 };

  const pushLine = () => {
    lines.push(current);
    current = { segments: [], width: 0 };
  };

  for (const token of tokens) {
    if (token.newline) {
      pushLine();
      continue;
    }

    const tokenWidth = measure(token.text, token.kind);
    if (current.width === 0 && /^\s+$/.test(token.text)) {
      continue;
    }

    if (current.width + tokenWidth <= safeMax) {
      appendSegment(current, token.text, token.kind, tokenWidth);
      continue;
    }

    if (current.segments.length > 0 && NO_LINE_START_RE.test(token.text)) {
      const moved = popLastGrapheme(current, measure);
      if (moved && current.segments.length > 0) {
        pushLine();
        appendSegment(current, moved.text, moved.kind, moved.width);
        appendSegment(current, token.text, token.kind, tokenWidth);
        continue;
      }
      if (moved) {
        appendSegment(current, moved.text, moved.kind, moved.width);
      }
      appendSegment(current, token.text, token.kind, tokenWidth);
      continue;
    }

    if (current.segments.length > 0) {
      pushLine();
      if (/^\s+$/.test(token.text)) continue;
    }

    if (tokenWidth <= safeMax || token.atomicPill) {
      appendSegment(current, token.text, token.kind, tokenWidth);
      continue;
    }

    for (const grapheme of segmentGraphemes(token.text)) {
      const gw = measure(grapheme, token.kind);
      if (current.width > 0 && current.width + gw > safeMax) {
        pushLine();
      }
      appendSegment(current, grapheme, token.kind, gw);
    }
  }

  if (current.segments.length > 0 || lines.length === 0) {
    lines.push(current);
  }
  return lines;
}

/** Computes rounded grid rectangles for up to 9 photos; extra images collapse into `+N` on the 9th slot. */
export function computePhotoGridLayout(
  photos: ReadonlyArray<{ width: number; height: number }>,
  contentWidth: number,
  gap = 8,
): { slots: PhotoGridSlot[]; totalHeight: number } {
  const count = photos.length;
  if (count === 0) return { slots: [], totalHeight: 0 };

  const visible = Math.min(9, count);
  const overflow = Math.max(0, count - 9);
  const slots: PhotoGridSlot[] = [];

  if (visible === 1) {
    const p = photos[0];
    const ratio = p.width > 0 && p.height > 0 ? p.height / p.width : 0.72;
    const clampedRatio = Math.min(2.2, Math.max(0.58, ratio));
    const h = Math.round(Math.min(480, Math.max(170, contentWidth * clampedRatio)));
    slots.push({ x: 0, y: 0, w: contentWidth, h, radius: 12, overflowCount: 0 });
    return { slots, totalHeight: h };
  }

  if (visible === 2) {
    const w = (contentWidth - gap) / 2;
    const h = Math.round(w * 0.88);
    slots.push({ x: 0, y: 0, w, h, radius: 10, overflowCount: 0 });
    slots.push({ x: w + gap, y: 0, w, h, radius: 10, overflowCount: 0 });
    return { slots, totalHeight: h };
  }

  if (visible === 3) {
    const topH = Math.round(contentWidth * 0.6);
    const botW = (contentWidth - gap) / 2;
    const botH = Math.round(botW * 0.82);
    slots.push({ x: 0, y: 0, w: contentWidth, h: topH, radius: 10, overflowCount: 0 });
    slots.push({ x: 0, y: topH + gap, w: botW, h: botH, radius: 10, overflowCount: 0 });
    slots.push({ x: botW + gap, y: topH + gap, w: botW, h: botH, radius: 10, overflowCount: 0 });
    return { slots, totalHeight: topH + gap + botH };
  }

  if (visible === 4) {
    const cell = Math.round((contentWidth - gap) / 2);
    for (let idx = 0; idx < 4; idx++) {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      slots.push({ x: col * (cell + gap), y: row * (cell + gap), w: cell, h: cell, radius: 10, overflowCount: 0 });
    }
    return { slots, totalHeight: cell * 2 + gap };
  }

  const cell = Math.round((contentWidth - gap * 2) / 3);
  const rows = Math.ceil(visible / 3);
  for (let idx = 0; idx < visible; idx++) {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    slots.push({
      x: col * (cell + gap),
      y: row * (cell + gap),
      w: cell,
      h: cell,
      radius: 8,
      overflowCount: idx === visible - 1 ? overflow : 0,
    });
  }
  return { slots, totalHeight: rows * cell + (rows - 1) * gap };
}

/** Clamps device-pixel export scale so long cards never hit WebView canvas memory caps. */
export function computeSafeCanvasScale(logicalW: number, logicalH: number, targetScale = 2): number {
  if (logicalW <= 0 || logicalH <= 0) return 1;
  const maxByPixels = Math.sqrt(MAX_CANVAS_PIXELS / (logicalW * logicalH));
  const maxByHeight = MAX_CANVAS_HEIGHT / logicalH;
  const clamped = Math.min(targetScale, maxByPixels, maxByHeight);
  return Math.max(1, clamped);
}

function traceRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, radius: number): void {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const graphemes = segmentGraphemes(text);
  let out = '';
  for (const g of graphemes) {
    if (ctx.measureText(`${out}${g}…`).width > maxWidth) break;
    out += g;
  }
  return `${out}…`;
}

function drawMapPinIcon(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number, color: string): void {
  const r = size * 0.34;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.45;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.arc(cx, cy - size * 0.1, r, Math.PI, 0, false);
  ctx.quadraticCurveTo(cx + r, cy + size * 0.22, cx, cy + size * 0.44);
  ctx.quadraticCurveTo(cx - r, cy + size * 0.22, cx - r, cy - size * 0.1);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy - size * 0.1, size * 0.12, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function drawMicIcon(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number, color: string): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.35;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  traceRoundedRect(ctx, cx - size * 0.16, cy - size * 0.4, size * 0.32, size * 0.52, size * 0.16);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy - size * 0.04, size * 0.3, 0, Math.PI, false);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx, cy + size * 0.26);
  ctx.lineTo(cx, cy + size * 0.42);
  ctx.stroke();
  ctx.restore();
}

function drawPaperclipIcon(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number, color: string): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.35;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.translate(cx, cy);
  ctx.rotate(-Math.PI / 4);
  traceRoundedRect(ctx, -size * 0.18, -size * 0.38, size * 0.36, size * 0.72, size * 0.18);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(0, -size * 0.16);
  ctx.lineTo(0, size * 0.2);
  ctx.stroke();
  ctx.restore();
}

function drawSparkIcon(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number, color: string): void {
  const half = size * 0.46;
  const inner = size * 0.14;
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx, cy - half);
  ctx.quadraticCurveTo(cx + inner * 0.4, cy - inner * 0.4, cx + half, cy);
  ctx.quadraticCurveTo(cx + inner * 0.4, cy + inner * 0.4, cx, cy + half);
  ctx.quadraticCurveTo(cx - inner * 0.4, cy + inner * 0.4, cx - half, cy);
  ctx.quadraticCurveTo(cx - inner * 0.4, cy - inner * 0.4, cx, cy - half);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawImageCover(
  ctx: CanvasRenderingContext2D,
  img: LoadedShareImage,
  slot: PhotoGridSlot,
  borderColor: string,
): void {
  ctx.save();
  traceRoundedRect(ctx, slot.x, slot.y, slot.w, slot.h, slot.radius);
  ctx.clip();

  const srcRatio = img.width > 0 && img.height > 0 ? img.width / img.height : 1;
  const dstRatio = slot.w / slot.h;
  let sx = 0;
  let sy = 0;
  let sw = img.width;
  let sh = img.height;
  if (srcRatio > dstRatio) {
    sw = img.height * dstRatio;
    sx = (img.width - sw) / 2;
  } else {
    sh = img.width / dstRatio;
    sy = (img.height - sh) / 2;
  }
  ctx.drawImage(img.source, sx, sy, sw, sh, slot.x, slot.y, slot.w, slot.h);

  if (slot.overflowCount > 0) {
    ctx.fillStyle = 'rgba(15, 23, 42, 0.52)';
    ctx.fillRect(slot.x, slot.y, slot.w, slot.h);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = `600 22px ${SANS_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`+${slot.overflowCount}`, slot.x + slot.w / 2, slot.y + slot.h / 2);
  }
  ctx.restore();

  ctx.save();
  traceRoundedRect(ctx, slot.x, slot.y, slot.w, slot.h, slot.radius);
  ctx.strokeStyle = borderColor;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
}

function fontForRun(kind: ShareCardRunKind, size: number, palette: ShareCardThemePalette, isHeading: boolean): string {
  const family = isHeading ? palette.fontHeading : palette.fontBody;
  if (kind === 'code') return `400 ${Math.max(12.5, size - 2)}px ${palette.fontCode}`;
  if (kind === 'tag') return `500 ${Math.max(13, size - 3)}px ${SANS_FONT}`;
  if (kind === 'bold-italic') return `italic 600 ${size}px ${family}`;
  if (kind === 'bold' || isHeading) return `600 ${size}px ${family}`;
  if (kind === 'italic') return `italic ${palette.fontBodyWeight} ${size}px ${family}`;
  return `${palette.fontBodyWeight} ${size}px ${family}`;
}

interface LayoutBlock {
  block: ShareCardBlock;
  lines: WrappedLine[];
  codeLines: string[];
  fontSize: number;
  lineHeight: number;
  indentPx: number;
  height: number;
  gapAfter: number;
}

interface LayoutMetrics {
  cardWidth: number;
  contentWidth: number;
  showMeta: boolean;
  showDateTime: boolean;
  showLocationPill: boolean;
  metaHeight: number;
  blocks: LayoutBlock[];
  bodyHeight: number;
  showEmptyText: boolean;
  photoGrid: { slots: PhotoGridSlot[]; totalHeight: number };
  attachmentLabels: Array<{ kind: 'audio' | 'file'; text: string }>;
  attachmentsHeight: number;
  footerHeight: number;
  cardHeight: number;
  totalWidth: number;
  totalHeight: number;
}

function measureLayout(ctx: CanvasRenderingContext2D, input: ShareCardRenderInput, palette: ShareCardThemePalette): LayoutMetrics {
  const cardWidth = LOGICAL_WIDTH - palette.outerPadX * 2;
  const contentWidth = cardWidth - palette.cardPadX * 2;

  const showDateTime = input.options.showTime;
  const showLocationPill = input.options.showLocation && input.content.location !== null && input.content.location.name.length > 0;
  const showMeta = showDateTime || showLocationPill;
  const hasEditorialParts = Boolean(showDateTime && input.dateParts);
  const metaHeight = !showMeta ? 0 : hasEditorialParts ? 54 : 34;

  const layoutBlocks: LayoutBlock[] = [];
  const rawBlocks = input.content.blocks;

  for (let idx = 0; idx < rawBlocks.length; idx++) {
    const block = rawBlocks[idx];
    const isLast = idx === rawBlocks.length - 1;
    if (block.type === 'divider') {
      layoutBlocks.push({
        block,
        lines: [],
        codeLines: [],
        fontSize: 0,
        lineHeight: 0,
        indentPx: 0,
        height: 16,
        gapAfter: isLast ? 0 : 12,
      });
      continue;
    }
    if (block.type === 'code') {
      const fontSize = 13.5;
      const lineHeight = 22;
      const codeLines: string[] = [];
      ctx.font = `400 ${fontSize}px ${palette.fontCode}`;
      const maxCodeW = contentWidth - 28;
      for (const rawLine of block.lines) {
        if (!rawLine) {
          codeLines.push('');
          continue;
        }
        let lineAcc = '';
        for (const g of segmentGraphemes(rawLine)) {
          if (lineAcc && ctx.measureText(lineAcc + g).width > maxCodeW) {
            codeLines.push(lineAcc);
            lineAcc = g;
          } else {
            lineAcc += g;
          }
        }
        codeLines.push(lineAcc);
      }
      const height = codeLines.length * lineHeight + 22;
      layoutBlocks.push({ block, lines: [], codeLines, fontSize, lineHeight, indentPx: 0, height, gapAfter: isLast ? 0 : 14 });
      continue;
    }

    const isHeading = block.type === 'heading';
    const fontSize = isHeading ? (block.level <= 2 ? 20 : 18) : block.type === 'quote' ? 15.5 : 17;
    const lineHeight = isHeading ? 30 : block.type === 'quote' ? 27 : 30;
    const indentPx = block.type === 'list' ? block.indent * 18 + 22 : 0;
    const availW = block.type === 'quote' ? contentWidth - 30 : contentWidth - indentPx;

    const lines = wrapInlineRuns(block.runs, availW, (text, kind) => {
      ctx.font = fontForRun(kind, fontSize, palette, isHeading);
      const extra = kind === 'code' ? 8 : kind === 'tag' ? 16 : kind === 'highlight' ? 4 : 0;
      return ctx.measureText(text).width + extra;
    });

    const verticalPad = block.type === 'quote' ? 18 : 0;
    const gapAfter = isLast ? 0 : block.type === 'list' ? 8 : isHeading ? 12 : 14;
    layoutBlocks.push({
      block,
      lines,
      codeLines: [],
      fontSize,
      lineHeight,
      indentPx,
      height: lines.length * lineHeight + verticalPad,
      gapAfter,
    });
  }

  let bodyHeight = layoutBlocks.reduce((sum, item) => sum + item.height + item.gapAfter, 0);
  const attachmentLabels: Array<{ kind: 'audio' | 'file'; text: string }> = [];
  if (input.content.audioCount > 0) {
    attachmentLabels.push({
      kind: 'audio',
      text: input.content.audioCount > 1 ? `${input.labels.audioLabel} ×${input.content.audioCount}` : input.labels.audioLabel,
    });
  }
  for (const name of input.content.fileNames) {
    attachmentLabels.push({ kind: 'file', text: name });
  }

  const showEmptyText =
    layoutBlocks.length === 0 && input.images.length === 0 && attachmentLabels.length === 0;
  if (showEmptyText) bodyHeight = 30;

  const photoGrid = computePhotoGridLayout(input.images, contentWidth, 8);
  const attachmentsHeight = attachmentLabels.length > 0 ? 28 : 0;
  const footerHeight = input.options.showWatermark ? 38 : 0;

  let innerH = palette.cardPadTop + palette.cardPadBottom;
  if (showMeta) innerH += metaHeight + (bodyHeight > 0 || photoGrid.totalHeight > 0 || attachmentsHeight > 0 ? 22 : 0);
  if (bodyHeight > 0) innerH += bodyHeight;
  if (photoGrid.totalHeight > 0) innerH += (bodyHeight > 0 ? 20 : 0) + photoGrid.totalHeight;
  if (attachmentsHeight > 0) innerH += (bodyHeight > 0 || photoGrid.totalHeight > 0 ? 16 : 0) + attachmentsHeight;
  if (footerHeight > 0) innerH += 24 + footerHeight;

  const cardHeight = Math.max(MIN_CARD_HEIGHT, innerH);
  return {
    cardWidth,
    contentWidth,
    showMeta,
    showDateTime,
    showLocationPill,
    metaHeight,
    blocks: layoutBlocks,
    bodyHeight,
    showEmptyText,
    photoGrid,
    attachmentLabels,
    attachmentsHeight,
    footerHeight,
    cardHeight,
    totalWidth: LOGICAL_WIDTH,
    totalHeight: cardHeight + palette.outerPadY * 2,
  };
}

function drawRunsLine(
  ctx: CanvasRenderingContext2D,
  line: WrappedLine,
  startX: number,
  baselineY: number,
  fontSize: number,
  palette: ShareCardThemePalette,
  isHeading: boolean,
): void {
  let x = startX;
  for (const seg of line.segments) {
    ctx.font = fontForRun(seg.kind, fontSize, palette, isHeading);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    if (seg.kind === 'code') {
      const boxH = fontSize + 6;
      const boxY = baselineY - boxH / 2;
      ctx.fillStyle = palette.codeBg;
      traceRoundedRect(ctx, x, boxY, seg.width, boxH, 6);
      ctx.fill();
      ctx.fillStyle = palette.codeText;
      ctx.fillText(seg.text, x + 4, baselineY + 0.5);
    } else if (seg.kind === 'tag') {
      const pillH = Math.max(22, fontSize + 6);
      const pillY = baselineY - pillH / 2;
      const pillW = seg.width - 2;
      ctx.fillStyle = palette.accentSoft;
      traceRoundedRect(ctx, x, pillY, pillW, pillH, 999);
      ctx.fill();
      ctx.fillStyle = palette.accent;
      ctx.fillText(seg.text, x + 7, baselineY + 0.5);
    } else if (seg.kind === 'highlight') {
      const boxH = fontSize + 5;
      const boxY = baselineY - boxH / 2;
      ctx.fillStyle = palette.highlightBg;
      traceRoundedRect(ctx, x, boxY, seg.width, boxH, 4);
      ctx.fill();
      ctx.fillStyle = palette.text;
      ctx.fillText(seg.text, x + 2, baselineY);
    } else if (seg.kind === 'strike') {
      ctx.fillStyle = palette.muted;
      ctx.fillText(seg.text, x, baselineY);
      ctx.strokeStyle = palette.muted;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(x, baselineY + 0.5);
      ctx.lineTo(x + seg.width, baselineY + 0.5);
      ctx.stroke();
    } else if (seg.kind === 'link') {
      ctx.fillStyle = palette.accent;
      ctx.fillText(seg.text, x, baselineY);
    } else {
      ctx.fillStyle = palette.text;
      ctx.fillText(seg.text, x, baselineY);
    }
    x += seg.width;
  }
}

/**
 * Renders a memo share card onto `canvas` at up to 2× resolution (auto-clamped
 * on tall memos to respect mobile WebView canvas limits).
 */
export function renderShareCardToCanvas(canvas: CanvasLike, input: ShareCardRenderInput): { width: number; height: number; scale: number } {
  const probeCtx = canvas.getContext('2d');
  if (!probeCtx) {
    throw new Error('CANVAS_UNAVAILABLE');
  }

  const palette = getThemePalette(input.options.theme, input.accentColor);
  const metrics = measureLayout(probeCtx, input, palette);
  const scale = computeSafeCanvasScale(metrics.totalWidth, metrics.totalHeight, 2);

  canvas.width = Math.round(metrics.totalWidth * scale);
  canvas.height = Math.round(metrics.totalHeight * scale);

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('CANVAS_UNAVAILABLE');
  }
  ctx.setTransform(scale, 0, 0, scale, 0, 0);

  // Outer backdrop / full-bleed surface gradient
  const bgGrad = ctx.createLinearGradient(0, 0, metrics.totalWidth, metrics.totalHeight);
  if (palette.canvasStops.length === 3) {
    bgGrad.addColorStop(0, palette.canvasStops[0]);
    bgGrad.addColorStop(0.55, palette.canvasStops[1]);
    bgGrad.addColorStop(1, palette.canvasStops[2]);
  } else {
    bgGrad.addColorStop(0, palette.canvasStops[0]);
    bgGrad.addColorStop(1, palette.canvasStops[1]);
  }
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, metrics.totalWidth, metrics.totalHeight);

  if (palette.glowTopLeft) {
    const glow = ctx.createRadialGradient(80, 50, 10, 80, 50, 310);
    glow.addColorStop(0, palette.glowTopLeft);
    glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, metrics.totalWidth, metrics.totalHeight);
  }
  if (palette.glowBottomRight) {
    const glow = ctx.createRadialGradient(metrics.totalWidth - 50, metrics.totalHeight - 50, 10, metrics.totalWidth - 50, metrics.totalHeight - 50, 270);
    glow.addColorStop(0, palette.glowBottomRight);
    glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, metrics.totalWidth, metrics.totalHeight);
  }

  const cardX = palette.outerPadX;
  const cardY = palette.outerPadY;

  if (palette.framed) {
    ctx.save();
    ctx.shadowColor = palette.cardShadow;
    ctx.shadowBlur = palette.cardShadowBlur;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = palette.cardShadowOffsetY;
    traceRoundedRect(ctx, cardX, cardY, metrics.cardWidth, metrics.cardHeight, palette.cardRadius);
    ctx.fillStyle = palette.cardBg;
    ctx.fill();
    ctx.restore();

    ctx.save();
    traceRoundedRect(ctx, cardX, cardY, metrics.cardWidth, metrics.cardHeight, palette.cardRadius);
    ctx.strokeStyle = palette.cardBorder;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  } else if (palette.insetFrame) {
    ctx.save();
    const inset = 14;
    traceRoundedRect(ctx, inset, inset, metrics.totalWidth - inset * 2, metrics.totalHeight - inset * 2, 10);
    ctx.strokeStyle = palette.insetFrame;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  const contentX = cardX + palette.cardPadX;
  let y = cardY + palette.cardPadTop;

  // Editorial header (calendar date anchor + time + optional location pill + hairline divider)
  if (metrics.showMeta) {
    const hasEditorialParts = Boolean(metrics.showDateTime && input.dateParts);
    const headerMidY = y + (hasEditorialParts ? 20 : 12);
    let rightLimit = contentX + metrics.contentWidth;

    if (metrics.showLocationPill && input.content.location) {
      ctx.font = `500 12px ${SANS_FONT}`;
      const maxLocTextW = metrics.showDateTime ? 132 : metrics.contentWidth - 36;
      const locLabel = truncateText(ctx, input.content.location.name, maxLocTextW);
      const pillW = Math.ceil(ctx.measureText(locLabel).width) + 28;
      const pillH = 26;
      const pillX = metrics.showDateTime ? contentX + metrics.contentWidth - pillW : contentX;
      const pillY = headerMidY - pillH / 2;

      traceRoundedRect(ctx, pillX, pillY, pillW, pillH, 999);
      ctx.fillStyle = palette.accentSoft;
      ctx.fill();
      ctx.strokeStyle = palette.pillBorder;
      ctx.lineWidth = 1;
      ctx.stroke();

      drawMapPinIcon(ctx, pillX + 12, headerMidY, 12, palette.accent);
      ctx.fillStyle = palette.accent;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(locLabel, pillX + 21, headerMidY + 0.5);
      if (metrics.showDateTime) rightLimit = pillX - 12;
    }

    if (metrics.showDateTime) {
      if (input.dateParts) {
        ctx.font = `600 34px ${palette.fontHeading}`;
        ctx.fillStyle = palette.text;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(input.dateParts.day, contentX, headerMidY + 1);
        const dayW = ctx.measureText(input.dateParts.day).width;

        const metaX = contentX + dayW + 12;
        const maxMetaW = Math.max(40, rightLimit - metaX);
        ctx.font = `500 12.5px ${SANS_FONT}`;
        ctx.fillStyle = palette.muted;
        ctx.fillText(truncateText(ctx, input.dateParts.monthYearWeekday, maxMetaW), metaX, headerMidY - 8);

        if (input.timestamp) {
          ctx.font = `600 12.5px ${SANS_FONT}`;
          ctx.fillStyle = palette.accent;
          ctx.fillText(input.timestamp, metaX, headerMidY + 10);
        }
      } else {
        let leftX = contentX;
        ctx.font = `600 12px ${SANS_FONT}`;
        const timeLabel = input.timestamp || '';
        const timePillW = timeLabel ? Math.ceil(ctx.measureText(timeLabel).width) + 16 : 0;
        const maxDateW = Math.max(40, rightLimit - leftX - (timePillW > 0 ? timePillW + 8 : 0));
        ctx.font = `500 13px ${SANS_FONT}`;
        const dateText = truncateText(ctx, input.dateLabel, maxDateW);
        ctx.fillStyle = palette.muted;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(dateText, leftX, headerMidY + 0.5);
        leftX += ctx.measureText(dateText).width + 8;

        if (timeLabel) {
          const pillH = 22;
          const pillY = headerMidY - pillH / 2;
          traceRoundedRect(ctx, leftX, pillY, timePillW, pillH, 999);
          ctx.fillStyle = palette.accentSoft;
          ctx.fill();
          ctx.font = `600 11.5px ${SANS_FONT}`;
          ctx.fillStyle = palette.accent;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(timeLabel, leftX + timePillW / 2, headerMidY + 0.5);
        }
      }
    }

    const dividerY = y + metrics.metaHeight - 2;
    ctx.strokeStyle = palette.divider;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(contentX, dividerY);
    ctx.lineTo(contentX + metrics.contentWidth, dividerY);
    ctx.stroke();

    y += metrics.metaHeight + (metrics.bodyHeight > 0 || metrics.photoGrid.totalHeight > 0 || metrics.attachmentsHeight > 0 ? 22 : 0);
  }

  // Body blocks
  if (metrics.showEmptyText) {
    ctx.font = `${palette.fontBodyWeight} 16px ${palette.fontBody}`;
    ctx.fillStyle = palette.muted;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(input.labels.emptyLabel, contentX, y + 15);
    y += metrics.bodyHeight;
  } else {
    for (const item of metrics.blocks) {
      const b = item.block;
      if (b.type === 'divider') {
        const lineY = y + item.height / 2;
        ctx.strokeStyle = palette.divider;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(contentX, lineY);
        ctx.lineTo(contentX + metrics.contentWidth, lineY);
        ctx.stroke();
        y += item.height + item.gapAfter;
        continue;
      }
      if (b.type === 'code') {
        traceRoundedRect(ctx, contentX, y, metrics.contentWidth, item.height, 10);
        ctx.fillStyle = palette.codeBg;
        ctx.fill();
        ctx.strokeStyle = palette.codeBorder;
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.font = `400 ${item.fontSize}px ${palette.fontCode}`;
        ctx.fillStyle = palette.codeText;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        let cy = y + 11 + item.lineHeight / 2;
        for (const cl of item.codeLines) {
          ctx.fillText(cl, contentX + 14, cy);
          cy += item.lineHeight;
        }
        y += item.height + item.gapAfter;
        continue;
      }

      if (b.type === 'quote') {
        traceRoundedRect(ctx, contentX, y, metrics.contentWidth, item.height, 10);
        ctx.fillStyle = palette.quoteBg;
        ctx.fill();
        ctx.fillStyle = palette.quoteBorder;
        traceRoundedRect(ctx, contentX, y, 3.5, item.height, 2);
        ctx.fill();

        let ly = y + 9 + item.lineHeight / 2;
        for (const line of item.lines) {
          drawRunsLine(ctx, line, contentX + 15, ly, item.fontSize, palette, false);
          ly += item.lineHeight;
        }
        y += item.height + item.gapAfter;
        continue;
      }

      if (b.type === 'list') {
        const markerX = contentX + b.indent * 18;
        ctx.font = `500 ${item.fontSize}px ${palette.fontBody}`;
        ctx.fillStyle = palette.accent;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(b.marker, markerX, y + item.lineHeight / 2);

        let ly = y + item.lineHeight / 2;
        for (const line of item.lines) {
          drawRunsLine(ctx, line, contentX + item.indentPx, ly, item.fontSize, palette, false);
          ly += item.lineHeight;
        }
        y += item.height + item.gapAfter;
        continue;
      }

      const isHeading = b.type === 'heading';
      let ly = y + item.lineHeight / 2;
      for (const line of item.lines) {
        drawRunsLine(ctx, line, contentX, ly, item.fontSize, palette, isHeading);
        ly += item.lineHeight;
      }
      y += item.height + item.gapAfter;
    }
  }

  // Photos
  if (metrics.photoGrid.totalHeight > 0) {
    if (metrics.bodyHeight > 0) y += 20;
    ctx.save();
    ctx.translate(contentX, y);
    for (let idx = 0; idx < metrics.photoGrid.slots.length; idx++) {
      const slot = metrics.photoGrid.slots[idx];
      const img = input.images[idx];
      if (!img) continue;
      drawImageCover(ctx, img, slot, palette.imageBorder);
    }
    ctx.restore();
    y += metrics.photoGrid.totalHeight;
  }

  // Attachments summary row
  if (metrics.attachmentLabels.length > 0) {
    if (metrics.bodyHeight > 0 || metrics.photoGrid.totalHeight > 0) y += 16;
    let ax = contentX;
    const maxRight = contentX + metrics.contentWidth;
    ctx.font = `500 12px ${SANS_FONT}`;
    for (const att of metrics.attachmentLabels) {
      const remaining = maxRight - ax - 28;
      if (remaining < 40) break;
      const label = truncateText(ctx, att.text, remaining);
      const pillW = Math.ceil(ctx.measureText(label).width) + 30;
      const pillH = 26;
      traceRoundedRect(ctx, ax, y, pillW, pillH, 8);
      ctx.fillStyle = palette.codeBg;
      ctx.fill();
      ctx.strokeStyle = palette.codeBorder;
      ctx.lineWidth = 1;
      ctx.stroke();

      if (att.kind === 'audio') {
        drawMicIcon(ctx, ax + 13, y + pillH / 2, 12, palette.accent);
      } else {
        drawPaperclipIcon(ctx, ax + 13, y + pillH / 2, 12, palette.muted);
      }
      ctx.fillStyle = palette.muted;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, ax + 23, y + pillH / 2 + 0.5);
      ax += pillW + 8;
    }
  }

  // Footer signature
  if (input.options.showWatermark) {
    const footerTop = cardY + metrics.cardHeight - palette.cardPadBottom - metrics.footerHeight + 8;
    ctx.strokeStyle = palette.divider;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(contentX, footerTop);
    ctx.lineTo(contentX + metrics.contentWidth, footerTop);
    ctx.stroke();

    const sigY = footerTop + 21;
    drawSparkIcon(ctx, contentX + 6, sigY, 11.5, palette.accent);
    ctx.font = `600 12px ${SANS_FONT}`;
    ctx.fillStyle = palette.muted;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(input.labels.watermark, contentX + 18, sigY + 0.5);
  }

  return { width: canvas.width, height: canvas.height, scale };
}
