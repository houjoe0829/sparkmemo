import {
  EditorSelection,
  type EditorState,
  type Extension,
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
import { setIcon } from 'obsidian';

export const NOTE_REF_PILL_ICON = 'file-text';
const CORE_MENTION_EXTENSIONS = new Set(['md', 'canvas', 'base']);
const STRIP_MENTION_EXT_RE = /\.(?:md|canvas|base|remix)$/i;

export type ReferenceTarget = string | {
  extension?: string | null;
  path?: string | null;
  name?: string | null;
};

/** Extract lowercase file extension from a TFile-like object or wikilink target string. */
export function extractReferenceExtension(fileOrTarget: ReferenceTarget | null | undefined): string {
  if (!fileOrTarget) return '';
  if (typeof fileOrTarget === 'object' && typeof fileOrTarget.extension === 'string' && fileOrTarget.extension) {
    return fileOrTarget.extension.toLowerCase();
  }
  const raw = typeof fileOrTarget === 'object'
    ? (fileOrTarget.path ?? fileOrTarget.name ?? '')
    : fileOrTarget;
  const pipeIndex = raw.indexOf('|');
  const beforePipe = (pipeIndex >= 0 ? raw.slice(0, pipeIndex) : raw).trim();
  const hashIndex = beforePipe.indexOf('#');
  const target = (hashIndex >= 0 ? beforePipe.slice(0, hashIndex) : beforePipe).trim();
  if (!target) return '';
  const slashIndex = target.lastIndexOf('/');
  const fileName = slashIndex >= 0 ? target.slice(slashIndex + 1) : target;
  const dotIndex = fileName.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === fileName.length - 1) return '';
  return fileName.slice(dotIndex + 1).toLowerCase();
}

export function isMentionableVaultFile(
  fileOrPath: ReferenceTarget | null | undefined,
  options?: { includeRemix?: boolean },
): boolean {
  const ext = extractReferenceExtension(fileOrPath);
  if (CORE_MENTION_EXTENSIONS.has(ext)) return true;
  return options?.includeRemix === true && ext === 'remix';
}

export function pickReferencePillIcon(fileOrTarget: ReferenceTarget | null | undefined): string {
  const ext = extractReferenceExtension(fileOrTarget);
  if (ext === 'remix') return 'layout-template';
  if (ext === 'canvas') return 'layout-dashboard';
  if (ext === 'base') return 'table';
  return NOTE_REF_PILL_ICON;
}

export function getMentionFileBadge(fileOrTarget: ReferenceTarget | null | undefined): string {
  const ext = extractReferenceExtension(fileOrTarget);
  if (ext === 'remix') return 'Remix';
  if (ext === 'canvas') return 'Canvas';
  if (ext === 'base') return 'Base';
  return '';
}

export interface NoteReferenceMatch {
  from: number;
  to: number;
  raw: string;
  target: string;
  label: string;
}

export interface InlineCodeSpan {
  from: number;
  to: number;
}

const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Format a wikilink target/alias into a compact capsule label (matching Koda). */
export function formatWikilinkLabel(rawInner: string): string {
  const pipeIndex = rawInner.indexOf('|');
  const targetPart = (pipeIndex >= 0 ? rawInner.slice(0, pipeIndex) : rawInner).trim();
  const aliasPart = pipeIndex >= 0 ? rawInner.slice(pipeIndex + 1).trim() : '';
  if (aliasPart.length > 0) return aliasPart;

  const hashIndex = targetPart.indexOf('#');
  const pathPart = (hashIndex >= 0 ? targetPart.slice(0, hashIndex) : targetPart).trim();
  const subpathPart = hashIndex >= 0 ? targetPart.slice(hashIndex + 1) : '';

  const slashIndex = pathPart.lastIndexOf('/');
  const fileName = slashIndex >= 0 ? pathPart.slice(slashIndex + 1) : pathPart;
  const base = fileName.replace(STRIP_MENTION_EXT_RE, '');

  if (subpathPart.length > 0) {
    const formattedSubpath = subpathPart
      .split('#')
      .map(segment => segment.trim())
      .filter(Boolean)
      .join(' > ');
    if (formattedSubpath.length > 0) {
      return base.length > 0 ? `${base} > ${formattedSubpath}` : formattedSubpath;
    }
  }

  return base || targetPart;
}

export function findInlineCodeSpans(line: string): InlineCodeSpan[] {
  const spans: InlineCodeSpan[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    let tickEnd = i;
    while (tickEnd < line.length && line[tickEnd] === '`') tickEnd += 1;
    const tickLen = tickEnd - i;

    let search = tickEnd;
    let closeStart = -1;
    while (search < line.length) {
      if (line[search] !== '`') {
        search += 1;
        continue;
      }
      let runEnd = search;
      while (runEnd < line.length && line[runEnd] === '`') runEnd += 1;
      if (runEnd - search === tickLen) {
        closeStart = search;
        break;
      }
      search = runEnd;
    }

    if (closeStart >= 0) {
      spans.push({ from: i, to: closeStart + tickLen });
      i = closeStart + tickLen;
    } else {
      i = tickEnd;
    }
  }
  return spans;
}

function isInsideSpan(pos: number, spans: readonly InlineCodeSpan[]): boolean {
  for (const span of spans) {
    if (pos >= span.from && pos < span.to) return true;
    if (pos < span.from) break;
  }
  return false;
}

/** Find complete `[[...]]` note links in a single line, skipping embeds, escapes, and inline code. */
export function findNoteReferencesInLine(line: string): NoteReferenceMatch[] {
  if (!line.includes('[[')) return [];
  const codeSpans = findInlineCodeSpans(line);
  const matches: NoteReferenceMatch[] = [];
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
    // Skip `![[embed]]` and escaped `\[[link]]`.
    if (open > 0 && (line[open - 1] === '!' || line[open - 1] === '\\')) {
      i = open + 2;
      continue;
    }

    const close = line.indexOf(']]', open + 2);
    if (close === -1) break;

    const inner = line.slice(open + 2, close);
    const nestedOpen = inner.indexOf('[[');
    // Allow filenames starting with a single `[` like `[[[2026] Plan]]` by only
    // treating `[[` as unclosed when another `[[` appears before `]]` (and not
    // immediately at offset 0 of a triple-bracket start).
    if (nestedOpen > 0) {
      i = open + 2 + nestedOpen;
      continue;
    }
    if (nestedOpen === 0 && !line.slice(close).startsWith(']]')) {
      // e.g. `[[[[note]]`: skip the stray outer `[[`.
      i = open + 2;
      continue;
    }

    if (isInsideSpan(close, codeSpans)) {
      i = open + 2;
      continue;
    }

    const trimmedInner = inner.trim();
    if (trimmedInner.length === 0) {
      i = close + 2;
      continue;
    }

    const pipeIndex = inner.indexOf('|');
    const target = (pipeIndex >= 0 ? inner.slice(0, pipeIndex) : inner).trim();
    const label = formatWikilinkLabel(inner);
    if (label.length === 0) {
      i = close + 2;
      continue;
    }

    matches.push({
      from: open,
      to: close + 2,
      raw: line.slice(open, close + 2),
      target,
      label,
    });
    i = close + 2;
  }

  return matches;
}

/** Find all `[[...]]` note links across a CodeMirror document, skipping fenced code blocks. */
export function findNoteReferences(doc: Text): NoteReferenceMatch[] {
  const results: NoteReferenceMatch[] = [];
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

    const lineMatches = findNoteReferencesInLine(line.text);
    for (const match of lineMatches) {
      results.push({
        from: line.from + match.from,
        to: line.from + match.to,
        raw: match.raw,
        target: match.target,
        label: match.label,
      });
    }
  }

  return results;
}

class NoteReferenceWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly ariaLabel: string,
    readonly selected: boolean,
    readonly icon: string = NOTE_REF_PILL_ICON,
  ) {
    super();
  }

  eq(other: NoteReferenceWidget): boolean {
    return (
      this.label === other.label
      && this.ariaLabel === other.ariaLabel
      && this.selected === other.selected
      && this.icon === other.icon
    );
  }

  toDOM(): HTMLElement {
    const pill = createSpan();
    pill.className = `jp-note-ref-pill jp-note-ref-pill--composer${this.selected ? ' jp-note-ref-pill--selected' : ''}`;
    pill.setAttribute('contenteditable', 'false');
    pill.setAttribute('aria-label', this.ariaLabel);

    const icon = createSpan();
    icon.className = 'jp-note-ref-pill-icon';
    icon.setAttribute('aria-hidden', 'true');
    if (typeof setIcon === 'function') {
      setIcon(icon, this.icon);
    }

    const label = createSpan();
    label.className = 'jp-note-ref-pill-label';
    label.textContent = this.label;

    pill.append(icon, label);
    return pill;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function buildNoteReferenceDecorations(state: EditorState): DecorationSet {
  const matches = findNoteReferences(state.doc);
  if (matches.length === 0) return Decoration.none;
  const selection = state.selection.main;
  const decorations = matches.map(match => {
    const selected = !selection.empty && selection.from < match.to && selection.to > match.from;
    const ariaLabel = match.target || match.label;
    return Decoration.replace({
      widget: new NoteReferenceWidget(match.label, ariaLabel, selected, pickReferencePillIcon(match.target)),
      deleteWithTrailingSpace: true,
    }).range(match.from, match.to);
  });
  return Decoration.set(decorations, true);
}

export const noteReferenceField = StateField.define<DecorationSet>({
  create: state => buildNoteReferenceDecorations(state),
  update: (current, tr) => (tr.docChanged || tr.selection ? buildNoteReferenceDecorations(tr.state) : current),
  provide: field => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.of(view => view.state.field(field)),
  ],
});

export interface NoteReferenceDeleteEdit {
  changes: { from: number; to: number };
  selection: ReturnType<typeof EditorSelection.cursor>;
  userEvent: 'delete.backward' | 'delete.forward';
}

export function computeNoteReferenceDeleteEdit(
  state: EditorState,
  backward: boolean,
): NoteReferenceDeleteEdit | null {
  if (state.readOnly || state.selection.ranges.length !== 1) return null;
  const selection = state.selection.main;
  let { from, to } = selection;
  // A completed `@` mention inserts a single trailing space and places the caret after it.
  const beforeSeparator = selection.empty && backward && from > 0
    && state.sliceDoc(from - 1, from) === ' ' ? from - 1 : from;
  let found = false;

  state.field(noteReferenceField).between(beforeSeparator, selection.to, (left, right, decoration) => {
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

export function clampSelectionOutsideNoteReferences(
  state: EditorState,
  start: number,
  end: number,
): { from: number; to: number } {
  const length = state.doc.length;
  let from = Math.max(0, Math.min(length, start));
  let to = Math.max(from, Math.min(length, end));
  const field = state.field(noteReferenceField, false);
  if (field) {
    field.between(0, length, (left, right) => {
      if (from > left && from < right) from = from === to ? right : left;
      if (to > left && to < right) to = right;
    });
  }
  return { from, to };
}

export function noteReferencePills(): Extension {
  const deleteReference = (view: EditorView, backward: boolean): boolean => {
    if (view.composing) return false;
    const edit = computeNoteReferenceDeleteEdit(view.state, backward);
    if (!edit) return false;
    view.dispatch({
      changes: edit.changes,
      selection: edit.selection,
      userEvent: edit.userEvent,
      scrollIntoView: true,
    });
    return true;
  };

  const backspace = (view: EditorView): boolean => deleteReference(view, true);
  const del = (view: EditorView): boolean => deleteReference(view, false);

  return [
    noteReferenceField,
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
    }),
  ];
}

/** Decorate rendered `a.internal-link` elements inside Memo cards as capsules. */
export function enhanceNoteReferencePills(container: HTMLElement): void {
  const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('a.internal-link'));
  for (const a of links) {
    if (a.classList.contains('jp-note-ref-pill')) continue;
    if (a.closest('pre, code')) continue;
    if (a.querySelector('img, audio, video')) continue;

    const href = (a.getAttribute('data-href') ?? a.getAttribute('href') ?? '').trim();
    const rawText = (a.textContent ?? '').trim();

    const icon = createSpan();
    icon.className = 'jp-note-ref-pill-icon';
    icon.setAttribute('aria-hidden', 'true');
    if (typeof setIcon === 'function') {
      setIcon(icon, pickReferencePillIcon(href));
    }

    const label = createSpan();
    label.className = 'jp-note-ref-pill-label';

    const hrefFileName = href.split('/').pop() ?? href;
    const shouldCompact = a.childElementCount === 0
      && href.length > 0
      && (
        rawText === href
        || rawText === href.replace(STRIP_MENTION_EXT_RE, '')
        || rawText === hrefFileName
        || rawText === hrefFileName.replace(STRIP_MENTION_EXT_RE, '')
      );

    if (shouldCompact) {
      label.textContent = formatWikilinkLabel(href);
      while (a.firstChild) a.removeChild(a.firstChild);
    } else {
      while (a.firstChild) label.appendChild(a.firstChild);
    }

    a.append(icon, label);
    a.classList.add('jp-note-ref-pill', 'jp-note-ref-pill--card');
    if (!a.getAttribute('aria-label')) {
      const labelText = (label.textContent ?? '').trim();
      if (href || labelText) a.setAttribute('aria-label', href || labelText);
    }
  }
}
