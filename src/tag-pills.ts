import {
  EditorSelection,
  type EditorState,
  type Extension,
  StateEffect,
  StateField,
  type Text,
  type Transaction,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  WidgetType,
} from '@codemirror/view';

import {
  findInlineCodeSpans,
  type InlineCodeSpan,
} from './note-reference-pills';
import { TAG_TOKEN_RE } from './section';

export interface TagPillMatch {
  from: number;
  to: number;
  raw: string;
}

export interface TagPillFieldState {
  decorations: DecorationSet;
  activeTypingRange: { from: number; to: number } | null;
}

export const commitActiveTagEffect = StateEffect.define<null>();

const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function isInsideSpans(pos: number, spans: readonly InlineCodeSpan[]): boolean {
  for (const span of spans) {
    if (pos >= span.from && pos < span.to) return true;
  }
  return false;
}

function findWikilinkAndEmbedSpans(
  line: string,
  codeSpans: readonly InlineCodeSpan[],
): InlineCodeSpan[] {
  if (!line.includes('[[')) return [];
  const spans: InlineCodeSpan[] = [];
  let i = 0;

  while (i < line.length - 1) {
    if (isInsideSpans(i, codeSpans)) {
      i += 1;
      continue;
    }
    const open = line.indexOf('[[', i);
    if (open === -1) break;
    if (isInsideSpans(open, codeSpans)) {
      i = open + 1;
      continue;
    }
    if (open > 0 && line[open - 1] === '\\') {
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
    if (isInsideSpans(close, codeSpans)) {
      i = open + 2;
      continue;
    }

    const isEmbed = open > 0 && line[open - 1] === '!' && !(open > 1 && line[open - 2] === '\\');
    spans.push({ from: isEmbed ? open - 1 : open, to: close + 2 });
    i = close + 2;
  }

  return spans;
}

function findMarkdownLinkSpans(
  line: string,
  codeSpans: readonly InlineCodeSpan[],
): InlineCodeSpan[] {
  if (!line.includes('[') || !line.includes('](')) return [];
  const spans: InlineCodeSpan[] = [];
  let i = 0;

  while (i < line.length) {
    if (isInsideSpans(i, codeSpans) || line[i] !== '[') {
      i += 1;
      continue;
    }
    if (i > 0 && line[i - 1] === '\\') {
      i += 1;
      continue;
    }
    if (line[i + 1] === '[') {
      i += 2;
      continue;
    }

    let j = i + 1;
    let bracketDepth = 1;
    while (j < line.length && bracketDepth > 0) {
      if (isInsideSpans(j, codeSpans)) {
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

    if (bracketDepth !== 0 || line[j + 1] !== '(') {
      i += 1;
      continue;
    }

    let k = j + 2;
    let parenDepth = 1;
    while (k < line.length && parenDepth > 0) {
      if (isInsideSpans(k, codeSpans)) {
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

    if (parenDepth === 0) {
      const from = i > 0 && line[i - 1] === '!' && !(i > 1 && line[i - 2] === '\\') ? i - 1 : i;
      spans.push({ from, to: k + 1 });
      i = k + 1;
    } else {
      i = j + 1;
    }
  }

  return spans;
}

/** Find valid inline `#tag` tokens in a single line, skipping code, wikilinks/embeds, markdown links, and numeric-only tokens. */
export function findTagsInLine(line: string): TagPillMatch[] {
  if (!line.includes('#')) return [];
  const codeSpans = findInlineCodeSpans(line);
  const excluded: InlineCodeSpan[] = [
    ...codeSpans,
    ...findWikilinkAndEmbedSpans(line, codeSpans),
    ...findMarkdownLinkSpans(line, codeSpans),
  ];
  const matches: TagPillMatch[] = [];

  for (const m of line.matchAll(TAG_TOKEN_RE)) {
    const boundary = m[1];
    const body = m[2];
    if (/^\p{N}+$/u.test(body)) continue;
    const from = (m.index ?? 0) + boundary.length;
    const to = from + 1 + body.length;
    if (isInsideSpans(from, excluded) || isInsideSpans(to - 1, excluded)) continue;
    matches.push({ from, to, raw: `#${body}` });
  }

  return matches;
}

/** Find all valid `#tag` tokens across a CodeMirror document, skipping fenced code blocks. */
export function findTags(doc: Text): TagPillMatch[] {
  const results: TagPillMatch[] = [];
  let openFence: string | null = null;

  for (let lineNo = 1; lineNo <= doc.lines; lineNo++) {
    const line = doc.line(lineNo);
    const fenceMatch = line.text.match(FENCE_PATTERN);
    if (!openFence) {
      if (fenceMatch) {
        openFence = fenceMatch[1];
        continue;
      }
    } else {
      if (
        fenceMatch
        && fenceMatch[1][0] === openFence[0]
        && fenceMatch[1].length >= openFence.length
        && !fenceMatch[2].trim()
      ) {
        openFence = null;
      }
      continue;
    }

    const lineMatches = findTagsInLine(line.text);
    for (const match of lineMatches) {
      results.push({
        from: line.from + match.from,
        to: line.from + match.to,
        raw: match.raw,
      });
    }
  }

  return results;
}

class TagPillWidget extends WidgetType {
  constructor(
    readonly raw: string,
    readonly selected: boolean,
  ) {
    super();
  }

  eq(other: TagPillWidget): boolean {
    return this.raw === other.raw && this.selected === other.selected;
  }

  toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const pill = doc.createElement('span');
    pill.className = `jp-tag-pill jp-tag-pill--composer${this.selected ? ' jp-tag-pill--selected' : ''}`;
    pill.setAttribute('contenteditable', 'false');
    pill.setAttribute('aria-label', this.raw);

    const label = doc.createElement('span');
    label.className = 'jp-tag-pill-label';
    label.textContent = this.raw;

    pill.append(label);
    return pill;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function resolveActiveTypingRange(
  prev: TagPillFieldState,
  tr: Transaction,
  matches: readonly TagPillMatch[],
): { from: number; to: number } | null {
  if (tr.effects.some(effect => effect.is(commitActiveTagEffect))) return null;
  const sel = tr.state.selection.main;
  if (!sel.empty) return null;

  if (!tr.docChanged) {
    const active = prev.activeTypingRange;
    if (!active) return null;
    if (
      sel.head > active.from
      && sel.head <= active.to
      && matches.some(match => match.from === active.from && match.to === active.to)
    ) {
      return active;
    }
    return null;
  }

  const isUserTyping = tr.isUserEvent('input')
    && !tr.isUserEvent('input.paste')
    && !tr.isUserEvent('input.drop');
  const isUserDelete = tr.isUserEvent('delete');

  if (isUserTyping || (isUserDelete && prev.activeTypingRange !== null)) {
    const typingMatch = matches.find(match => sel.head > match.from && sel.head <= match.to);
    return typingMatch ? { from: typingMatch.from, to: typingMatch.to } : null;
  }

  return null;
}

function buildTagPillDecorations(
  state: EditorState,
  matches: readonly TagPillMatch[],
  activeTypingRange: { from: number; to: number } | null,
): DecorationSet {
  if (matches.length === 0) return Decoration.none;
  const selection = state.selection.main;
  const decorations = [];

  for (const match of matches) {
    if (
      activeTypingRange
      && match.from === activeTypingRange.from
      && match.to === activeTypingRange.to
    ) {
      continue;
    }
    const selected = !selection.empty && selection.from < match.to && selection.to > match.from;
    decorations.push(
      Decoration.replace({
        widget: new TagPillWidget(match.raw, selected),
        deleteWithTrailingSpace: true,
      }).range(match.from, match.to),
    );
  }

  return decorations.length > 0 ? Decoration.set(decorations, true) : Decoration.none;
}

export const tagPillField = StateField.define<TagPillFieldState>({
  create: state => {
    const matches = findTags(state.doc);
    return {
      decorations: buildTagPillDecorations(state, matches, null),
      activeTypingRange: null,
    };
  },
  update: (current, tr) => {
    if (
      !tr.docChanged
      && !tr.selection
      && !tr.effects.some(effect => effect.is(commitActiveTagEffect))
    ) {
      return current;
    }
    const matches = findTags(tr.state.doc);
    const activeTypingRange = resolveActiveTypingRange(current, tr, matches);
    return {
      decorations: buildTagPillDecorations(tr.state, matches, activeTypingRange),
      activeTypingRange,
    };
  },
  provide: field => [
    EditorView.decorations.from(field, value => value.decorations),
    EditorView.atomicRanges.of(view => view.state.field(field).decorations),
  ],
});

export interface TagPillDeleteEdit {
  changes: { from: number; to: number };
  selection: ReturnType<typeof EditorSelection.cursor>;
  userEvent: 'delete.backward' | 'delete.forward';
}

export function computeTagPillDeleteEdit(
  state: EditorState,
  backward: boolean,
): TagPillDeleteEdit | null {
  if (state.readOnly || state.selection.ranges.length !== 1) return null;
  const selection = state.selection.main;
  let { from, to } = selection;
  const beforeSeparator = selection.empty && backward && from > 0
    && state.sliceDoc(from - 1, from) === ' ' ? from - 1 : from;
  let found = false;

  state.field(tagPillField).decorations.between(beforeSeparator, selection.to, (left, right, decoration) => {
    const spec = decoration.spec as { deleteWithTrailingSpace?: boolean };
    const touches = selection.empty
      ? backward
        ? selection.head > left && (selection.head <= right
          || (beforeSeparator === right && spec.deleteWithTrailingSpace === true))
        : selection.head >= left && selection.head < right
      : selection.from < right && selection.to > left;
    if (!touches) return;
    found = true;
    from = Math.min(from, left);
    to = Math.max(to, right);
  });

  if (!found) return null;
  return {
    changes: { from, to },
    selection: EditorSelection.cursor(from, backward ? -1 : 1),
    userEvent: backward ? 'delete.backward' : 'delete.forward',
  };
}

export function clampSelectionOutsideTagPills(
  state: EditorState,
  start: number,
  end: number,
): { from: number; to: number } {
  const length = state.doc.length;
  let from = Math.max(0, Math.min(length, start));
  let to = Math.max(from, Math.min(length, end));
  const field = state.field(tagPillField, false);
  if (field) {
    field.decorations.between(0, length, (left, right) => {
      if (from > left && from < right) from = from === to ? right : left;
      if (to > left && to < right) to = right;
    });
  }
  return { from, to };
}

export function isPosTouchingLockedTagPill(state: EditorState, pos: number): boolean {
  const field = state.field(tagPillField, false);
  if (!field) return false;
  let touching = false;
  field.decorations.between(0, state.doc.length, (left, right) => {
    if (pos > left && pos <= right) touching = true;
  });
  return touching;
}

export function tagPills(): Extension {
  const deleteTagPill = (view: EditorView, backward: boolean): boolean => {
    if (view.composing) return false;
    const edit = computeTagPillDeleteEdit(view.state, backward);
    if (!edit) return false;
    view.dispatch({
      changes: edit.changes,
      selection: edit.selection,
      userEvent: edit.userEvent,
      scrollIntoView: true,
    });
    return true;
  };

  const backspace = (view: EditorView): boolean => deleteTagPill(view, true);
  const del = (view: EditorView): boolean => deleteTagPill(view, false);

  return [
    tagPillField,
    keymap.of([
      { key: 'Backspace', run: backspace, shift: backspace },
      { key: 'Delete', run: del, shift: del },
    ]),
    EditorView.domEventHandlers({
      beforeinput: (event, view) => {
        if (event.isComposing || view.composing) return false;
        if (event.inputType === 'deleteContentBackward') {
          if (backspace(view)) {
            event.preventDefault();
            return true;
          }
          return false;
        }
        if (event.inputType === 'deleteContentForward') {
          if (del(view)) {
            event.preventDefault();
            return true;
          }
          return false;
        }
        return false;
      },
      blur: (_event, view) => {
        if (view.composing) return false;
        if (view.state.field(tagPillField, false)?.activeTypingRange) {
          view.dispatch({ effects: commitActiveTagEffect.of(null) });
        }
        return false;
      },
    }),
  ];
}

/** Decorate rendered `a.tag` elements inside Memo cards as capsules matching the composer. */
export function enhanceTagPills(container: HTMLElement): void {
  const tags = Array.from(container.querySelectorAll<HTMLAnchorElement>('a.tag'));
  for (const a of tags) {
    if (a.classList.contains('jp-tag-pill')) continue;
    if (a.closest('pre, code')) continue;
    if (!(a.textContent ?? '').trim()) continue;

    const doc = a.ownerDocument;
    const label = doc.createElement('span');
    label.className = 'jp-tag-pill-label';
    while (a.firstChild) label.appendChild(a.firstChild);
    a.appendChild(label);
    a.classList.add('jp-tag-pill', 'jp-tag-pill--card');
  }
}
