import {
  Annotation,
  type ChangeSpec,
  EditorSelection,
  EditorState,
  type Extension,
  StateEffect,
  StateField,
  type Text,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  WidgetType,
} from '@codemirror/view';

import { parseMarkdownListLine } from './markdown-lists';
import { findInlineCodeSpans, type InlineCodeSpan } from './note-reference-pills';
import { TAG_TOKEN_RE } from './section';

export interface FencedCodeBlock {
  startLine: number;
  endLine: number;
  closed: boolean;
  fenceChar: string;
  fenceLen: number;
  language: string;
}

export interface MarkdownLivePreviewOptions {
  handleRawNewlineFallback?: boolean;
}

export interface InlineMarkdownToken {
  kind: 'code' | 'bold-italic' | 'bold' | 'italic' | 'strike' | 'highlight' | 'link';
  from: number;
  to: number;
  openLen: number;
  closeLen: number;
  className: string;
}

interface QuoteLineMatch {
  indent: string;
  markers: string;
  space: string;
  prefixLength: number;
  depth: number;
  content: string;
}

interface HeadingLineMatch {
  level: number;
  prefixLength: number;
  content: string;
}

interface LivePreviewState {
  focused: boolean;
  decorations: DecorationSet;
}

const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_PATTERN = /^(#{1,6})( +)(.*)$/;
const QUOTE_PATTERN = /^([ \t]*)(>(?:[ \t]*>)*)([ \t]?)(.*)$/;
const HR_HYPHEN_PATTERN = /^ {0,3}(?:-[ \t]*){3,}$/;
const HR_OTHER_PATTERN = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const ASCII_WORD_RE = /[A-Za-z0-9]/;
const BARE_URL_RE = /https?:\/\/[^\s<>()]+/gi;

const quoteEditAnnotation = Annotation.define<boolean>();
export const focusChangeEffect = StateEffect.define<boolean>();

function isClosingFence(lineText: string, fenceChar: string, fenceLen: number): boolean {
  const match = lineText.match(FENCE_PATTERN);
  return Boolean(
    match
    && match[1][0] === fenceChar
    && match[1].length >= fenceLen
    && !match[2].trim(),
  );
}

/** Find all fenced code blocks (1-based line numbers) in a CodeMirror document. */
export function findFencedCodeBlocks(doc: Text): FencedCodeBlock[] {
  const blocks: FencedCodeBlock[] = [];
  let current: FencedCodeBlock | null = null;

  for (let lineNo = 1; lineNo <= doc.lines; lineNo++) {
    const text = doc.line(lineNo).text;
    if (!current) {
      const open = text.match(FENCE_PATTERN);
      if (open) {
        current = {
          startLine: lineNo,
          endLine: doc.lines,
          closed: false,
          fenceChar: open[1][0],
          fenceLen: open[1].length,
          language: open[2].trim().split(/\s+/)[0] ?? '',
        };
      }
      continue;
    }

    if (isClosingFence(text, current.fenceChar, current.fenceLen)) {
      current.endLine = lineNo;
      current.closed = true;
      blocks.push(current);
      current = null;
    }
  }

  if (current) {
    blocks.push(current);
  }
  return blocks;
}

/** Check whether a character offset inside a plain string lies inside a fenced code block. */
export function isPosInFencedCode(text: string, pos: number): boolean {
  const clamped = Math.max(0, Math.min(pos, text.length));
  const lines = text.split('\n');
  let offset = 0;
  let openFence: { char: string; len: number } | null = null;

  for (const line of lines) {
    const lineEnd = offset + line.length;
    const inThisLine = clamped >= offset && clamped <= lineEnd;
    if (!openFence) {
      const match = line.match(FENCE_PATTERN);
      if (match) {
        if (inThisLine) return true;
        openFence = { char: match[1][0], len: match[1].length };
      } else if (inThisLine) {
        return false;
      }
    } else {
      if (inThisLine) return true;
      if (isClosingFence(line, openFence.char, openFence.len)) {
        openFence = null;
      }
    }
    offset = lineEnd + 1;
  }
  return false;
}

function parseHeadingLine(lineText: string): HeadingLineMatch | null {
  const match = lineText.match(HEADING_PATTERN);
  if (!match) return null;
  return {
    level: match[1].length,
    prefixLength: match[1].length + match[2].length,
    content: match[3],
  };
}

function parseQuoteLine(lineText: string): QuoteLineMatch | null {
  const match = lineText.match(QUOTE_PATTERN);
  if (!match) return null;
  const [, indent, markers, space, content] = match;
  const depth = Math.max(1, (markers.match(/>/g) ?? []).length);
  return {
    indent,
    markers,
    space,
    prefixLength: indent.length + markers.length + space.length,
    depth,
    content,
  };
}

function isHorizontalRuleLine(
  doc: Text,
  lineNo: number,
  fencedLines: Set<number>,
  closingFenceLines: Set<number>,
): boolean {
  if (fencedLines.has(lineNo)) return false;
  const text = doc.line(lineNo).text;
  if (HR_OTHER_PATTERN.test(text)) return true;
  if (!HR_HYPHEN_PATTERN.test(text)) return false;
  if (lineNo === 1) return true;

  const prevNo = lineNo - 1;
  if (closingFenceLines.has(prevNo)) return true;
  if (fencedLines.has(prevNo)) return false;
  const prevText = doc.line(prevNo).text;
  if (prevText.trim().length === 0) return true;
  if (parseHeadingLine(prevText)) return true;
  if (parseQuoteLine(prevText)) return true;
  if (parseMarkdownListLine(prevText)) return true;
  if (HR_OTHER_PATTERN.test(prevText)) return true;
  if (HR_HYPHEN_PATTERN.test(prevText)) {
    return isHorizontalRuleLine(doc, prevNo, fencedLines, closingFenceLines);
  }
  return false;
}

function isEscaped(line: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === '\\'; i--) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function isInsideSpan(pos: number, spans: readonly InlineCodeSpan[]): boolean {
  for (const span of spans) {
    if (pos >= span.from && pos < span.to) return true;
  }
  return false;
}

function findSpanAt(pos: number, spans: readonly InlineCodeSpan[]): InlineCodeSpan | null {
  for (const span of spans) {
    if (pos >= span.from && pos < span.to) return span;
  }
  return null;
}

function findWikilinkAndEmbedSpans(
  line: string,
  codeSpans: readonly InlineCodeSpan[],
): InlineCodeSpan[] {
  if (!line.includes('[[')) return [];
  const spans: InlineCodeSpan[] = [];
  let i = 0;
  while (i < line.length - 1) {
    if (isInsideSpan(i, codeSpans)) {
      i += 1;
      continue;
    }
    const open = line.indexOf('[[', i);
    if (open === -1) break;
    if (isInsideSpan(open, codeSpans)) {
      i = open + 1;
      continue;
    }
    if (open > 0 && line[open - 1] === '\\' && !isEscaped(line, open - 1)) {
      i = open + 2;
      continue;
    }
    const close = line.indexOf(']]', open + 2);
    if (close === -1) break;
    const inner = line.slice(open + 2, close);
    const nestedOpen = inner.indexOf('[[');
    if (nestedOpen > 0) {
      i = open + 2 + nestedOpen;
      continue;
    }
    if (nestedOpen === 0 && !line.slice(close).startsWith(']]')) {
      i = open + 2;
      continue;
    }
    if (isInsideSpan(close, codeSpans)) {
      i = open + 2;
      continue;
    }
    const isEmbed = open > 0 && line[open - 1] === '!' && !isEscaped(line, open - 1);
    spans.push({ from: isEmbed ? open - 1 : open, to: close + 2 });
    i = close + 2;
  }
  return spans;
}

function findMarkdownLinkEnd(
  line: string,
  bracketStart: number,
  codeSpans: readonly InlineCodeSpan[],
): { labelEnd: number; urlStart: number; urlEnd: number; closeEnd: number } | null {
  let j = bracketStart + 1;
  let bracketDepth = 1;
  while (j < line.length && bracketDepth > 0) {
    if (isInsideSpan(j, codeSpans)) {
      j += 1;
      continue;
    }
    if (line[j] === '\\') {
      j += 2;
      continue;
    }
    if (line[j] === '[') bracketDepth += 1;
    else if (line[j] === ']') bracketDepth -= 1;
    if (bracketDepth > 0) j += 1;
  }
  if (bracketDepth !== 0 || line[j + 1] !== '(') return null;

  const urlStart = j + 2;
  let k = urlStart;
  let parenDepth = 1;
  while (k < line.length && parenDepth > 0) {
    if (isInsideSpan(k, codeSpans)) {
      k += 1;
      continue;
    }
    if (line[k] === '\\') {
      k += 2;
      continue;
    }
    if (line[k] === '(') parenDepth += 1;
    else if (line[k] === ')') parenDepth -= 1;
    if (parenDepth > 0) k += 1;
  }
  if (parenDepth !== 0) return null;
  return { labelEnd: j, urlStart, urlEnd: k, closeEnd: k + 1 };
}

function findSpecialLinkSpans(
  line: string,
  codeSpans: readonly InlineCodeSpan[],
): InlineCodeSpan[] {
  if (!line.includes('](')) return [];
  const spans: InlineCodeSpan[] = [];
  let i = 0;
  while (i < line.length) {
    if (isInsideSpan(i, codeSpans) || line[i] !== '[') {
      i += 1;
      continue;
    }
    if (isEscaped(line, i) || line[i + 1] === '[') {
      i += 1;
      continue;
    }
    const parsed = findMarkdownLinkEnd(line, i, codeSpans);
    if (!parsed) {
      i += 1;
      continue;
    }
    const isImage = i > 0 && line[i - 1] === '!' && !isEscaped(line, i - 1);
    const url = line.slice(parsed.urlStart, parsed.urlEnd).trim();
    if (isImage || /^geo:/i.test(url)) {
      spans.push({ from: isImage ? i - 1 : i, to: parsed.closeEnd });
      i = parsed.closeEnd;
      continue;
    }
    i = parsed.closeEnd;
  }
  return spans;
}

function findBareUrlSpans(
  line: string,
  excluded: readonly InlineCodeSpan[],
): InlineCodeSpan[] {
  if (!line.includes('http://') && !line.includes('https://') && !line.includes('HTTP://') && !line.includes('HTTPS://')) {
    return [];
  }
  const spans: InlineCodeSpan[] = [];
  BARE_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_URL_RE.exec(line)) !== null) {
    const start = match.index;
    if (isInsideSpan(start, excluded)) continue;
    let url = match[0];
    // Do not swallow closing markdown markers immediately wrapping a bare URL.
    url = url.replace(/[.,!?;:'"~=*_]+$/, '');
    if (url.length > 0) {
      spans.push({ from: start, to: start + url.length });
    }
  }
  return spans;
}

function findTagSpans(
  line: string,
  excluded: readonly InlineCodeSpan[],
): InlineCodeSpan[] {
  if (!line.includes('#')) return [];
  const spans: InlineCodeSpan[] = [];
  for (const m of line.matchAll(TAG_TOKEN_RE)) {
    const boundary = m[1];
    const body = m[2];
    if (/^\p{N}+$/u.test(body)) continue;
    const from = (m.index ?? 0) + boundary.length;
    const to = from + 1 + body.length;
    if (isInsideSpan(from, excluded) || isInsideSpan(to - 1, excluded)) continue;
    spans.push({ from, to });
  }
  return spans;
}

function countDelimiterRun(line: string, pos: number, ch: string, limit: number): number {
  let end = pos;
  while (end < limit && line[end] === ch) end += 1;
  return end - pos;
}

function isDelimiterOpenerValid(line: string, pos: number, len: number, limit: number, ch: string): boolean {
  const after = pos + len < limit ? line[pos + len] : '';
  if (!after || /\s/.test(after)) return false;
  if (ch === '_') {
    const before = pos > 0 ? line[pos - 1] : '';
    if (before && ASCII_WORD_RE.test(before)) return false;
  }
  return true;
}

function isDelimiterCloserValid(line: string, closePos: number, len: number, ch: string): boolean {
  const before = closePos > 0 ? line[closePos - 1] : '';
  if (!before || /\s/.test(before)) return false;
  if (ch === '_') {
    const after = closePos + len < line.length ? line[closePos + len] : '';
    if (after && ASCII_WORD_RE.test(after)) return false;
  }
  return true;
}

function findClosingDelimiter(
  line: string,
  searchFrom: number,
  limit: number,
  ch: string,
  len: number,
  protectedSpans: readonly InlineCodeSpan[],
): number {
  let i = searchFrom;
  while (i < limit) {
    const span = findSpanAt(i, protectedSpans);
    if (span) {
      i = span.to;
      continue;
    }
    if (line[i] !== ch || isEscaped(line, i)) {
      i += 1;
      continue;
    }
    const runLen = countDelimiterRun(line, i, ch, limit);
    if (runLen >= len) {
      let candidate = -1;
      if (len === 1) {
        if (runLen === 1 || runLen === 3) {
          candidate = i;
        }
      } else if (len === 2) {
        candidate = runLen === 2 ? i : i + runLen - 2;
      } else if (len === 3) {
        candidate = i + runLen - 3;
      }
      if (candidate >= searchFrom && isDelimiterCloserValid(line, candidate, len, ch)) {
        return candidate;
      }
    }
    i += runLen;
  }
  return -1;
}

function parseRange(
  line: string,
  from: number,
  to: number,
  codeSpans: readonly InlineCodeSpan[],
  protectedSpans: readonly InlineCodeSpan[],
  tokens: InlineMarkdownToken[],
): void {
  let i = from;
  while (i < to) {
    const codeSpan = findSpanAt(i, codeSpans);
    if (codeSpan && codeSpan.from === i && codeSpan.to <= to) {
      let tickLen = 0;
      while (i + tickLen < codeSpan.to && line[i + tickLen] === '`') tickLen += 1;
      tokens.push({
        kind: 'code',
        from: codeSpan.from,
        to: codeSpan.to,
        openLen: tickLen,
        closeLen: tickLen,
        className: 'jp-md-inline-code',
      });
      i = codeSpan.to;
      continue;
    }

    const protectedSpan = findSpanAt(i, protectedSpans);
    if (protectedSpan) {
      i = Math.min(to, protectedSpan.to);
      continue;
    }

    if (isEscaped(line, i)) {
      i += 1;
      continue;
    }

    const ch = line[i];

    // Markdown link [label](url)
    if (ch === '[' && line[i + 1] !== '[' && !(i > 0 && line[i - 1] === '!' && !isEscaped(line, i - 1))) {
      const parsed = findMarkdownLinkEnd(line, i, codeSpans);
      if (parsed && parsed.closeEnd <= to) {
        const url = line.slice(parsed.urlStart, parsed.urlEnd).trim();
        if (url.length > 0 && !/^geo:/i.test(url)) {
          const openLen = 1;
          const closeLen = parsed.closeEnd - parsed.labelEnd;
          tokens.push({
            kind: 'link',
            from: i,
            to: parsed.closeEnd,
            openLen,
            closeLen,
            className: 'jp-md-link',
          });
          if (parsed.labelEnd > i + 1) {
            parseRange(line, i + 1, parsed.labelEnd, codeSpans, protectedSpans, tokens);
          }
          i = parsed.closeEnd;
          continue;
        }
      }
    }

    // Highlight ==...== and strikethrough ~~...~~
    if ((ch === '=' || ch === '~') && i + 1 < to && line[i + 1] === ch) {
      const runLen = countDelimiterRun(line, i, ch, to);
      if (runLen === 2 && isDelimiterOpenerValid(line, i, 2, to, ch)) {
        const closePos = findClosingDelimiter(line, i + 2, to, ch, 2, protectedSpans);
        if (closePos > i + 2) {
          tokens.push({
            kind: ch === '=' ? 'highlight' : 'strike',
            from: i,
            to: closePos + 2,
            openLen: 2,
            closeLen: 2,
            className: ch === '=' ? 'jp-md-highlight' : 'jp-md-strike',
          });
          parseRange(line, i + 2, closePos, codeSpans, protectedSpans, tokens);
          i = closePos + 2;
          continue;
        }
      }
    }

    // Emphasis / Strong: *, _, **, __, ***, ___
    if (ch === '*' || ch === '_') {
      const runLen = countDelimiterRun(line, i, ch, to);
      const tryLengths = runLen >= 3 ? [3, 2, 1] : runLen === 2 ? [2, 1] : [1];
      let matched = false;
      for (const len of tryLengths) {
        if (!isDelimiterOpenerValid(line, i, len, to, ch)) continue;
        const closePos = findClosingDelimiter(line, i + len, to, ch, len, protectedSpans);
        if (closePos > i + len) {
          const kind: InlineMarkdownToken['kind'] = len === 3 ? 'bold-italic' : len === 2 ? 'bold' : 'italic';
          const className = len === 3
            ? 'jp-md-strong jp-md-em'
            : len === 2
              ? 'jp-md-strong'
              : 'jp-md-em';
          tokens.push({
            kind,
            from: i,
            to: closePos + len,
            openLen: len,
            closeLen: len,
            className,
          });
          parseRange(line, i + len, closePos, codeSpans, protectedSpans, tokens);
          i = closePos + len;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      i += runLen;
      continue;
    }

    i += 1;
  }
}

/** Parse inline Markdown tokens inside a single line starting at `startOffset`. */
export function parseInlineMarkdownInLine(line: string, startOffset = 0): InlineMarkdownToken[] {
  if (startOffset >= line.length) return [];
  const codeSpans = findInlineCodeSpans(line).filter(span => span.from >= startOffset);
  const wikiSpans = findWikilinkAndEmbedSpans(line, codeSpans);
  const specialLinks = findSpecialLinkSpans(line, codeSpans);
  const urlAndTagExcluded = [...codeSpans, ...wikiSpans, ...specialLinks];
  const bareUrls = findBareUrlSpans(line, urlAndTagExcluded);
  const tagSpans = findTagSpans(line, [...urlAndTagExcluded, ...bareUrls]);
  const protectedSpans = [...codeSpans, ...wikiSpans, ...specialLinks, ...bareUrls, ...tagSpans]
    .sort((a, b) => a.from - b.from || b.to - a.to);

  const tokens: InlineMarkdownToken[] = [];
  parseRange(line, startOffset, line.length, codeSpans, protectedSpans, tokens);
  return tokens;
}

class CodeFenceWidget extends WidgetType {
  constructor(
    readonly language: string,
    readonly isOpening: boolean,
  ) {
    super();
  }

  eq(other: CodeFenceWidget): boolean {
    return this.language === other.language && this.isOpening === other.isOpening;
  }

  toDOM(): HTMLElement {
    const el = createSpan({
      cls: this.isOpening ? 'jp-md-codeblock-fence jp-md-codeblock-fence--open' : 'jp-md-codeblock-fence jp-md-codeblock-fence--close',
      attr: { 'aria-hidden': 'true' },
    });
    if (this.isOpening && this.language) {
      el.createSpan({
        cls: 'jp-md-codeblock-lang',
        text: this.language,
      });
    }
    return el;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class HorizontalRuleWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const wrapper = createSpan({
      cls: 'jp-md-hr',
      attr: { 'aria-hidden': 'true' },
    });
    wrapper.createSpan({ cls: 'jp-md-hr-rule' });
    return wrapper;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function selectionTouchesRange(state: EditorState, focused: boolean, from: number, to: number): boolean {
  if (!focused) return false;
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

function buildLivePreviewDecorations(state: EditorState, focused: boolean): DecorationSet {
  const blocks = findFencedCodeBlocks(state.doc);
  const blockByStart = new Map<number, FencedCodeBlock>();
  const blockByClose = new Map<number, FencedCodeBlock>();
  const fencedLines = new Set<number>();
  const closingFenceLines = new Set<number>();

  for (const block of blocks) {
    blockByStart.set(block.startLine, block);
    if (block.closed) {
      blockByClose.set(block.endLine, block);
      closingFenceLines.add(block.endLine);
    }
    for (let ln = block.startLine; ln <= block.endLine; ln++) {
      fencedLines.add(ln);
    }
  }

  const lineAndMarkDecos = [];
  const replaceDecos: Array<{ from: number; to: number; deco: Decoration }> = [];
  const addReplace = (from: number, to: number, deco: Decoration) => {
    if (to <= from) return;
    replaceDecos.push({ from, to, deco });
  };

  for (let lineNo = 1; lineNo <= state.doc.lines; lineNo++) {
    const line = state.doc.line(lineNo);

    if (fencedLines.has(lineNo)) {
      const openBlock = blockByStart.get(lineNo);
      const closeBlock = blockByClose.get(lineNo);
      if (openBlock) {
        const singleLineUnclosed = !openBlock.closed && openBlock.startLine === openBlock.endLine;
        const cls = singleLineUnclosed
          ? 'jp-md-codeblock-line jp-md-codeblock-open jp-md-codeblock-close'
          : 'jp-md-codeblock-line jp-md-codeblock-open';
        lineAndMarkDecos.push(Decoration.line({ attributes: { class: cls } }).range(line.from));
        const active = selectionTouchesRange(state, focused, line.from, line.to);
        if (!active) {
          addReplace(
            line.from,
            line.to,
            Decoration.replace({ widget: new CodeFenceWidget(openBlock.language, true) }),
          );
        } else if (line.to > line.from) {
          lineAndMarkDecos.push(Decoration.mark({ class: 'jp-md-syntax-mark' }).range(line.from, line.to));
        }
        continue;
      }
      if (closeBlock) {
        lineAndMarkDecos.push(
          Decoration.line({ attributes: { class: 'jp-md-codeblock-line jp-md-codeblock-close' } }).range(line.from),
        );
        const active = selectionTouchesRange(state, focused, line.from, line.to);
        if (!active) {
          addReplace(
            line.from,
            line.to,
            Decoration.replace({ widget: new CodeFenceWidget('', false) }),
          );
        } else if (line.to > line.from) {
          lineAndMarkDecos.push(Decoration.mark({ class: 'jp-md-syntax-mark' }).range(line.from, line.to));
        }
        continue;
      }
      lineAndMarkDecos.push(
        Decoration.line({ attributes: { class: 'jp-md-codeblock-line jp-md-codeblock-body' } }).range(line.from),
      );
      continue;
    }

    if (isHorizontalRuleLine(state.doc, lineNo, fencedLines, closingFenceLines)) {
      const active = selectionTouchesRange(state, focused, line.from, line.to);
      lineAndMarkDecos.push(Decoration.line({ attributes: { class: 'jp-md-hr-line' } }).range(line.from));
      if (!active) {
        addReplace(line.from, line.to, Decoration.replace({ widget: new HorizontalRuleWidget() }));
      } else if (line.to > line.from) {
        lineAndMarkDecos.push(Decoration.mark({ class: 'jp-md-syntax-mark' }).range(line.from, line.to));
      }
      continue;
    }

    let inlineStart = 0;
    const heading = parseHeadingLine(line.text);
    const quote = heading ? null : parseQuoteLine(line.text);

    if (heading) {
      inlineStart = heading.prefixLength;
      lineAndMarkDecos.push(
        Decoration.line({
          attributes: { class: `jp-md-heading jp-md-h${heading.level}` },
        }).range(line.from),
      );
      const active = selectionTouchesRange(state, focused, line.from, line.to);
      if (!active) {
        addReplace(line.from, line.from + heading.prefixLength, Decoration.replace({}));
      } else {
        lineAndMarkDecos.push(
          Decoration.mark({ class: 'jp-md-syntax-mark' }).range(line.from, line.from + heading.prefixLength),
        );
      }
    } else if (quote) {
      inlineStart = quote.prefixLength;
      const prevIsQuote = lineNo > 1 && !fencedLines.has(lineNo - 1) && parseQuoteLine(state.doc.line(lineNo - 1).text) !== null;
      const nextIsQuote = lineNo < state.doc.lines && !fencedLines.has(lineNo + 1) && parseQuoteLine(state.doc.line(lineNo + 1).text) !== null;
      const classes = ['jp-md-quote-line'];
      if (!prevIsQuote) classes.push('jp-md-quote-first');
      if (!nextIsQuote) classes.push('jp-md-quote-last');
      lineAndMarkDecos.push(
        Decoration.line({
          attributes: {
            class: classes.join(' '),
            style: `--jp-quote-depth: ${quote.depth};`,
          },
        }).range(line.from),
      );
      const active = selectionTouchesRange(state, focused, line.from, line.to);
      if (!active) {
        addReplace(line.from, line.from + quote.prefixLength, Decoration.replace({}));
      } else {
        lineAndMarkDecos.push(
          Decoration.mark({ class: 'jp-md-syntax-mark' }).range(line.from, line.from + quote.prefixLength),
        );
      }
    } else {
      const list = parseMarkdownListLine(line.text);
      if (list) inlineStart = list.prefixLength;
    }

    const tokens = parseInlineMarkdownInLine(line.text, inlineStart);
    for (const token of tokens) {
      const docFrom = line.from + token.from;
      const docTo = line.from + token.to;
      const contentFrom = docFrom + token.openLen;
      const contentTo = docTo - token.closeLen;
      const active = selectionTouchesRange(state, focused, docFrom, docTo);

      if (contentTo > contentFrom) {
        lineAndMarkDecos.push(
          Decoration.mark({ class: token.className }).range(contentFrom, contentTo),
        );
      }

      if (active) {
        if (token.openLen > 0) {
          lineAndMarkDecos.push(
            Decoration.mark({ class: 'jp-md-syntax-mark' }).range(docFrom, contentFrom),
          );
        }
        if (token.closeLen > 0) {
          lineAndMarkDecos.push(
            Decoration.mark({ class: 'jp-md-syntax-mark' }).range(contentTo, docTo),
          );
        }
      } else {
        if (token.openLen > 0) {
          addReplace(docFrom, contentFrom, Decoration.replace({}));
        }
        if (token.closeLen > 0) {
          addReplace(contentTo, docTo, Decoration.replace({}));
        }
      }
    }
  }

  replaceDecos.sort((a, b) => a.from - b.from || a.to - b.to);
  let lastEnd = -1;
  for (const item of replaceDecos) {
    if (item.from < lastEnd) continue;
    lineAndMarkDecos.push(item.deco.range(item.from, item.to));
    lastEnd = item.to;
  }

  return Decoration.set(lineAndMarkDecos, true);
}

function isLineFencedInDoc(doc: Text, targetLineNo: number): boolean {
  for (const block of findFencedCodeBlocks(doc)) {
    if (targetLineNo >= block.startLine && targetLineNo <= block.endLine) return true;
  }
  return false;
}

export function computeEnterQuoteEdit(state: EditorState): { changes: ChangeSpec; selection: EditorSelection } | null {
  if (state.readOnly || state.selection.ranges.length !== 1) return null;
  const range = state.selection.main;
  const line = state.doc.lineAt(range.from);
  if (range.to > line.to) return null;
  if (isLineFencedInDoc(state.doc, line.number)) return null;
  const quote = parseQuoteLine(line.text);
  if (!quote) return null;
  const prefixEnd = line.from + quote.prefixLength;
  if (range.from < prefixEnd) return null;

  if (range.empty && quote.content.trim().length === 0 && range.from === line.to) {
    return {
      changes: { from: line.from, to: line.to, insert: '' },
      selection: EditorSelection.create([EditorSelection.cursor(line.from)]),
    };
  }

  const nextPrefix = `${quote.indent}${quote.markers} `;
  return {
    changes: { from: range.from, to: range.to, insert: `\n${nextPrefix}` },
    selection: EditorSelection.create([EditorSelection.cursor(range.from + 1 + nextPrefix.length)]),
  };
}

function continueQuoteOnEnter(view: EditorView): boolean {
  if (view.state.readOnly || view.composing) return false;
  const edit = computeEnterQuoteEdit(view.state);
  if (!edit) return false;
  view.dispatch({
    changes: edit.changes,
    selection: edit.selection,
    annotations: quoteEditAnnotation.of(true),
    userEvent: 'input.type',
    scrollIntoView: true,
  });
  return true;
}

function backspaceQuotePrefix(view: EditorView): boolean {
  if (view.state.readOnly || view.composing) return false;
  const { state } = view;
  if (state.selection.ranges.length !== 1) return false;
  const sel = state.selection.main;
  if (!sel.empty) return false;
  const line = state.doc.lineAt(sel.from);
  if (isLineFencedInDoc(state.doc, line.number)) return false;
  const quote = parseQuoteLine(line.text);
  if (!quote) return false;
  const prefixEnd = line.from + quote.prefixLength;
  if (sel.from !== prefixEnd) return false;

  view.dispatch({
    changes: { from: line.from, to: prefixEnd, insert: '' },
    selection: EditorSelection.cursor(line.from),
    annotations: quoteEditAnnotation.of(true),
    userEvent: 'delete.backward',
    scrollIntoView: true,
  });
  return true;
}

export const markdownLivePreviewField = StateField.define<LivePreviewState>({
  create: state => ({
    focused: true,
    decorations: buildLivePreviewDecorations(state, true),
  }),
  update: (current, tr) => {
    let focused = current.focused;
    let focusChanged = false;
    for (const effect of tr.effects) {
      if (effect.is(focusChangeEffect) && effect.value !== focused) {
        focused = effect.value;
        focusChanged = true;
      }
    }
    if (!tr.docChanged && !tr.selection && !focusChanged) return current;
    return {
      focused,
      decorations: buildLivePreviewDecorations(tr.state, focused),
    };
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations),
});

export function markdownLivePreview(options: MarkdownLivePreviewOptions = {}): Extension {
  const extensions: Extension[] = [
    markdownLivePreviewField,
    keymap.of([
      { key: 'Enter', run: continueQuoteOnEnter, shift: continueQuoteOnEnter },
      { key: 'Backspace', run: backspaceQuotePrefix, shift: backspaceQuotePrefix },
    ]),
    EditorView.domEventHandlers({
      focus: (_event, view) => {
        if (!view.state.field(markdownLivePreviewField, false)?.focused) {
          view.dispatch({ effects: focusChangeEffect.of(true) });
        }
        return false;
      },
      blur: (_event, view) => {
        if (view.state.field(markdownLivePreviewField, false)?.focused) {
          view.dispatch({ effects: focusChangeEffect.of(false) });
        }
        return false;
      },
    }),
  ];

  if (options.handleRawNewlineFallback) {
    extensions.push(
      EditorState.transactionFilter.of(tr => {
        if (tr.annotation(quoteEditAnnotation) || !tr.docChanged) return tr;
        if (
          !tr.isUserEvent('input')
          || tr.isUserEvent('input.paste')
          || tr.isUserEvent('input.complete')
          || tr.isUserEvent('input.type.compose')
        ) {
          return tr;
        }
        if (tr.startState.selection.ranges.length !== 1) return tr;
        const startSel = tr.startState.selection.main;
        let changeCount = 0;
        let isRawNewline = false;
        tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          changeCount += 1;
          isRawNewline = changeCount === 1
            && fromA === startSel.from
            && toA === startSel.to
            && inserted.toString() === '\n';
        });
        if (changeCount !== 1 || !isRawNewline) return tr;
        const edit = computeEnterQuoteEdit(tr.startState);
        if (!edit) return tr;
        return {
          changes: edit.changes,
          selection: edit.selection,
          annotations: quoteEditAnnotation.of(true),
          userEvent: 'input.type',
          scrollIntoView: true,
        };
      }),
    );
  }

  return extensions;
}
