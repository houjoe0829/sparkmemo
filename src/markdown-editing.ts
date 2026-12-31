import {
  Annotation,
  type ChangeSpec,
  EditorSelection,
  EditorState,
  type Extension,
} from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';

import { isPosInFencedCode } from './markdown-live-preview';

export type MarkdownFormatAction = 'bold' | 'italic' | 'code' | 'strike' | 'highlight' | 'link';

export interface FormatEditResult {
  changes: ChangeSpec;
  selection: EditorSelection;
}

const WRAP_CHARS = new Set(['*', '_', '~', '=', '`']);
const MARKER_BY_ACTION: Record<Exclude<MarkdownFormatAction, 'link'>, string> = {
  bold: '**',
  italic: '*',
  code: '`',
  strike: '~~',
  highlight: '==',
};
const URL_ONLY_RE = /^https?:\/\/\S+$/i;

const markdownEditAnnotation = Annotation.define<boolean>();

function countRunBefore(text: string, pos: number, ch: string): number {
  let count = 0;
  for (let i = pos - 1; i >= 0 && text[i] === ch; i--) count += 1;
  return count;
}

function countRunAfter(text: string, pos: number, ch: string): number {
  let count = 0;
  for (let i = pos; i < text.length && text[i] === ch; i++) count += 1;
  return count;
}

function isWrappedOutside(docText: string, from: number, to: number, action: Exclude<MarkdownFormatAction, 'link'>): boolean {
  const marker = MARKER_BY_ACTION[action];
  const len = marker.length;
  if (from < len || to + len > docText.length) return false;
  if (action === 'italic') {
    const leftStars = countRunBefore(docText, from, '*');
    const rightStars = countRunAfter(docText, to, '*');
    return leftStars % 2 === 1 && rightStars % 2 === 1;
  }
  if (action === 'bold') {
    return countRunBefore(docText, from, '*') >= 2 && countRunAfter(docText, to, '*') >= 2;
  }
  return docText.slice(from - len, from) === marker && docText.slice(to, to + len) === marker;
}

function isWrappedInside(selected: string, action: Exclude<MarkdownFormatAction, 'link'>): boolean {
  const marker = MARKER_BY_ACTION[action];
  const len = marker.length;
  if (selected.length <= len * 2) return false;
  if (!selected.startsWith(marker) || !selected.endsWith(marker)) return false;
  if (action === 'italic') {
    const leadStars = countRunAfter(selected, 0, '*');
    const trailStars = countRunBefore(selected, selected.length, '*');
    return leadStars % 2 === 1 && trailStars % 2 === 1;
  }
  return true;
}

/** Compute a toggleable Markdown formatting edit for the current single-line selection or caret. */
export function computeFormatCommand(
  state: EditorState,
  action: MarkdownFormatAction,
): FormatEditResult | null {
  if (state.readOnly || state.selection.ranges.length !== 1) return null;
  const sel = state.selection.main;
  const { from, to } = sel;
  if (state.doc.lineAt(from).number !== state.doc.lineAt(to).number) return null;

  const docText = state.doc.toString();
  if (isPosInFencedCode(docText, from)) return null;

  if (action === 'link') {
    if (from < to) {
      const selected = docText.slice(from, to);
      const trimmed = selected.trim();
      if (URL_ONLY_RE.test(trimmed)) {
        const insert = `[](${trimmed})`;
        return {
          changes: { from, to, insert },
          selection: EditorSelection.create([EditorSelection.cursor(from + 1)]),
        };
      }
      const insert = `[${selected}]()`;
      return {
        changes: { from, to, insert },
        selection: EditorSelection.create([EditorSelection.cursor(from + selected.length + 3)]),
      };
    }
    return {
      changes: { from, to, insert: '[]()' },
      selection: EditorSelection.create([EditorSelection.cursor(from + 1)]),
    };
  }

  const marker = MARKER_BY_ACTION[action];
  const len = marker.length;

  if (from === to) {
    if (isWrappedOutside(docText, from, to, action)) {
      return {
        changes: { from: from - len, to: to + len, insert: '' },
        selection: EditorSelection.create([EditorSelection.cursor(from - len)]),
      };
    }
    return {
      changes: { from, to, insert: `${marker}${marker}` },
      selection: EditorSelection.create([EditorSelection.cursor(from + len)]),
    };
  }

  if (isWrappedOutside(docText, from, to, action)) {
    const inner = docText.slice(from, to);
    return {
      changes: { from: from - len, to: to + len, insert: inner },
      selection: EditorSelection.create([EditorSelection.range(from - len, to - len)]),
    };
  }

  const selected = docText.slice(from, to);
  if (isWrappedInside(selected, action)) {
    const inner = selected.slice(len, selected.length - len);
    return {
      changes: { from, to, insert: inner },
      selection: EditorSelection.create([EditorSelection.range(from, to - len * 2)]),
    };
  }

  return {
    changes: { from, to, insert: `${marker}${selected}${marker}` },
    selection: EditorSelection.create([EditorSelection.range(from + len, to + len)]),
  };
}

/** Apply a Markdown formatting command directly to a CodeMirror EditorView. */
export function applyMarkdownFormat(view: EditorView, action: MarkdownFormatAction): boolean {
  if (view.composing) return false;
  const edit = computeFormatCommand(view.state, action);
  if (!edit) return false;
  view.dispatch({
    changes: edit.changes,
    selection: edit.selection,
    annotations: markdownEditAnnotation.of(true),
    userEvent: 'input.format',
    scrollIntoView: true,
  });
  return true;
}

/**
 * Provides Markdown formatting shortcuts and single-line selection auto-wrapping
 * without using `beforeinput` (safe on mobile IMEs).
 */
export function markdownEditing(): Extension {
  const wrapFilter = EditorState.transactionFilter.of(tr => {
    if (tr.annotation(markdownEditAnnotation) || !tr.docChanged) return tr;
    if (
      !tr.isUserEvent('input.type')
      || tr.isUserEvent('input.paste')
      || tr.isUserEvent('input.drop')
      || tr.isUserEvent('input.complete')
      || tr.isUserEvent('input.type.compose')
    ) {
      return tr;
    }
    if (tr.startState.selection.ranges.length !== 1) return tr;
    const startSel = tr.startState.selection.main;
    if (startSel.empty) return tr;
    if (tr.startState.doc.lineAt(startSel.from).number !== tr.startState.doc.lineAt(startSel.to).number) {
      return tr;
    }
    const docText = tr.startState.doc.toString();
    if (isPosInFencedCode(docText, startSel.from)) return tr;

    let changeCount = 0;
    const wrapState: { char: string | null } = { char: null };
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      changeCount += 1;
      const insertedText = inserted.toString();
      if (
        changeCount === 1
        && fromA === startSel.from
        && toA === startSel.to
        && insertedText.length === 1
        && WRAP_CHARS.has(insertedText)
      ) {
        wrapState.char = insertedText;
      }
    });
    const wrapChar = wrapState.char;
    if (changeCount !== 1 || !wrapChar) return tr;

    const selected = docText.slice(startSel.from, startSel.to);
    return {
      changes: { from: startSel.from, to: startSel.to, insert: `${wrapChar}${selected}${wrapChar}` },
      selection: EditorSelection.range(startSel.from + 1, startSel.to + 1),
      annotations: markdownEditAnnotation.of(true),
      userEvent: 'input.type',
      scrollIntoView: true,
    };
  });

  const bindFormat = (action: MarkdownFormatAction) => (view: EditorView) => applyMarkdownFormat(view, action);

  return [
    wrapFilter,
    keymap.of([
      { key: 'Mod-b', run: bindFormat('bold') },
      { key: 'Mod-i', run: bindFormat('italic') },
      { key: 'Mod-e', run: bindFormat('code') },
      { key: 'Mod-k', run: bindFormat('link') },
      { key: 'Mod-Shift-x', run: bindFormat('strike') },
      { key: 'Mod-Shift-h', run: bindFormat('highlight') },
    ]),
  ];
}
