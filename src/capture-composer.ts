import { history, historyKeymap, standardKeymap } from '@codemirror/commands';
import { EditorSelection, EditorState, Transaction } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';

import {
  applyMarkdownFormat,
  markdownEditing,
  type MarkdownFormatAction,
} from './markdown-editing';
import { markdownLists } from './markdown-lists';
import { markdownLivePreview } from './markdown-live-preview';
import {
  clampSelectionOutsideNoteReferences,
  noteReferencePills,
} from './note-reference-pills';
import {
  clampSelectionOutsideTagPills,
  isPosTouchingLockedTagPill,
  tagPills,
} from './tag-pills';

export interface CaptureInputElement extends HTMLElement {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  placeholder: string;
  setSelectionRange(start: number, end: number, direction?: 'forward' | 'backward' | 'none'): void;
  getCoordsAtPos?(pos: number): { top: number; bottom: number; left: number; right: number } | null;
  isPosTouchingLockedTagPill?(pos: number): boolean;
  readonly isCodeMirror?: boolean;
}

export interface CaptureComposerHandle {
  readonly element: CaptureInputElement;
  readonly isCodeMirror: boolean;
  focus(options?: FocusOptions): void;
  scrollToEnd(): void;
  applyFormat?(action: MarkdownFormatAction): boolean;
  destroy(): void;
}

export interface CaptureComposerOptions {
  isMobile?: boolean;
}

export function createCaptureComposer(
  parent: HTMLElement,
  initialPlaceholder: string,
  options: CaptureComposerOptions = {},
): CaptureComposerHandle {
  const canMountCodeMirror = typeof HTMLElement !== 'undefined'
    && typeof parent.instanceOf === 'function'
    && parent.instanceOf(HTMLElement)
    && typeof parent.ownerDocument.createRange === 'function';

  if (!canMountCodeMirror) {
    const fallback = parent.createEl('textarea', {
      cls: 'jp-capture-input',
      attr: {
        placeholder: initialPlaceholder,
        rows: '3',
      },
    }) as unknown as CaptureInputElement;
    return {
      element: fallback,
      isCodeMirror: false,
      focus(focusOptions?: FocusOptions) {
        fallback.focus(focusOptions);
      },
      scrollToEnd() {
        fallback.scrollTop = fallback.scrollHeight;
      },
      destroy() {},
    };
  }

  let placeholderText = initialPlaceholder;
  let programmaticWrite = false;
  let publishingInput = false;
  let destroyed = false;
  let editor!: EditorView;
  let element!: CaptureInputElement;

  const createState = (doc: string): EditorState => EditorState.create({
    doc,
    extensions: [
      history(),
      noteReferencePills(),
      tagPills(),
      markdownLists({ handleRawNewlineFallback: options.isMobile === true }),
      markdownLivePreview({ handleRawNewlineFallback: options.isMobile === true }),
      markdownEditing(),
      keymap.of([...historyKeymap, ...standardKeymap]),
      EditorView.lineWrapping,
      EditorView.editorAttributes.of({ class: 'jp-capture-editor' }),
      EditorView.contentAttributes.of({
        class: 'jp-capture-input',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': placeholderText,
        dir: 'auto',
      }),
      EditorView.updateListener.of(update => {
        if (!update.docChanged || programmaticWrite || destroyed) return;
        publishingInput = true;
        try {
          const win = element.ownerDocument.defaultView;
          const EventCtor = win ? win.Event : Event;
          element.dispatchEvent(new EventCtor('input', { bubbles: true }));
        } finally {
          publishingInput = false;
        }
      }),
    ],
  });

  editor = new EditorView({
    state: createState(''),
    parent,
  });
  element = editor.contentDOM as CaptureInputElement;

  const setText = (text: string): void => {
    if (text && text === editor.state.doc.toString()) return;
    programmaticWrite = true;
    try {
      if (!text) {
        editor.setState(createState(''));
      } else {
        const previous = editor.state.doc.toString();
        let from = 0;
        while (from < previous.length && from < text.length && previous[from] === text[from]) from++;
        let oldEnd = previous.length;
        let newEnd = text.length;
        while (oldEnd > from && newEnd > from && previous[oldEnd - 1] === text[newEnd - 1]) {
          oldEnd--;
          newEnd--;
        }
        editor.dispatch({
          changes: { from, to: oldEnd, insert: text.slice(from, newEnd) },
          selection: EditorSelection.cursor(text.length),
          annotations: Transaction.addToHistory.of(false),
        });
      }
    } finally {
      programmaticWrite = false;
    }
  };

  const setSelection = (start: number, end: number, direction?: 'forward' | 'backward' | 'none'): void => {
    const afterRefs = clampSelectionOutsideNoteReferences(editor.state, start, end);
    const { from, to } = clampSelectionOutsideTagPills(editor.state, afterRefs.from, afterRefs.to);
    editor.dispatch({
      selection: direction === 'backward'
        ? EditorSelection.range(to, from)
        : EditorSelection.range(from, to),
    });
  };

  Object.defineProperties(element, {
    value: {
      get: () => editor.state.doc.toString(),
      set: (text: string) => setText(text),
    },
    selectionStart: {
      get: () => editor.state.selection.main.from,
      set: (start: number) => setSelection(start, Math.max(start, editor.state.selection.main.to)),
    },
    selectionEnd: {
      get: () => editor.state.selection.main.to,
      set: (end: number) => setSelection(Math.min(end, editor.state.selection.main.from), end),
    },
    placeholder: {
      get: () => placeholderText,
      set: (text: string) => {
        placeholderText = text;
        element.setAttribute('aria-label', text);
      },
    },
    isCodeMirror: {
      value: true,
    },
  });

  element.setSelectionRange = (start, end, direction) => setSelection(start, end, direction);
  element.getCoordsAtPos = pos => {
    const clamped = Math.max(0, Math.min(pos, editor.state.doc.length));
    const coords = editor.coordsAtPos(clamped);
    if (!coords) return null;
    return {
      top: coords.top,
      bottom: coords.bottom,
      left: coords.left,
      right: coords.right,
    };
  };
  element.isPosTouchingLockedTagPill = pos => isPosTouchingLockedTagPill(editor.state, pos);

  const onNativeInput = (event: Event): void => {
    if (!publishingInput && event.isTrusted) event.stopImmediatePropagation();
  };
  const onCompositionKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.key === 'Process' || editor.composing) {
      event.stopImmediatePropagation();
    }
  };
  element.addEventListener('input', onNativeInput, { capture: true });
  element.addEventListener('keydown', onCompositionKeydown, { capture: true });

  return {
    element,
    isCodeMirror: true,
    focus() {
      if (destroyed) return;
      editor.focus();
    },
    scrollToEnd() {
      if (destroyed) return;
      editor.scrollDOM.scrollTop = editor.scrollDOM.scrollHeight;
    },
    applyFormat(action: MarkdownFormatAction): boolean {
      if (destroyed) return false;
      return applyMarkdownFormat(editor, action);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      element.removeEventListener('input', onNativeInput, { capture: true });
      element.removeEventListener('keydown', onCompositionKeydown, { capture: true });
      editor.destroy();
      editor.dom.remove();
    },
  };
}
