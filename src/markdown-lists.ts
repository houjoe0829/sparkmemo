import {
  Annotation,
  type ChangeSpec,
  EditorSelection,
  EditorState,
  type Extension,
  type SelectionRange,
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

export interface ParsedMarkdownListLine {
  kind: 'bullet' | 'ordered' | 'task';
  indent: string;
  indentWidth: number;
  depth: number;
  marker: string;
  orderedNumber: number | null;
  space: string;
  prefixLength: number;
  content: string;
  taskChecked?: boolean;
}

export interface MarkdownListsOptions {
  handleRawNewlineFallback?: boolean;
}

interface ListDecorationState {
  decorations: DecorationSet;
  atomic: DecorationSet;
}

interface ListEdit {
  changes: ChangeSpec;
  selection: SelectionRange;
}

const TASK_LIST_PATTERN = /^([ \t]*)([-*+])( +)\[([ xX])\]( +)(.*)$/;
const UNORDERED_LIST_PATTERN = /^([ \t]*)([-*+])( +)(.*)$/;
const ORDERED_LIST_PATTERN = /^([ \t]*)(\d{1,4})(\.)( +)(.*)$/;
const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const BULLET_GLYPHS = ['•', '◦', '▪'] as const;
const MAX_LIST_DEPTH = 4;

const listEditAnnotation = Annotation.define<boolean>();

function measureIndentWidth(indent: string): number {
  let width = 0;
  for (const ch of indent) {
    width += ch === '\t' ? 2 : 1;
  }
  return width;
}

function measureDepth(indentWidth: number): number {
  return Math.min(MAX_LIST_DEPTH, Math.floor(indentWidth / 2));
}

function outdentIndent(indent: string): string {
  if (indent.endsWith('\t')) return indent.slice(0, -1);
  return indent.replace(/ {1,2}$/, '');
}

function computeMarkerWidth(parsed: ParsedMarkdownListLine): string {
  if (parsed.kind === 'task') return '1.55em';
  if (parsed.kind === 'bullet') return '1.35em';
  if (parsed.marker.length <= 2) return '1.6em';
  if (parsed.marker.length === 3) return '2.1em';
  if (parsed.marker.length === 4) return '2.6em';
  return '3.1em';
}

export function parseMarkdownListLine(lineText: string): ParsedMarkdownListLine | null {
  const task = lineText.match(TASK_LIST_PATTERN);
  if (task) {
    const [, indent, marker, space1, checkChar, space2, content] = task;
    const indentWidth = measureIndentWidth(indent);
    return {
      kind: 'task',
      indent,
      indentWidth,
      depth: measureDepth(indentWidth),
      marker,
      orderedNumber: null,
      space: space1,
      prefixLength: indent.length + marker.length + space1.length + 3 + space2.length,
      content,
      taskChecked: checkChar.toLowerCase() === 'x',
    };
  }

  const unordered = lineText.match(UNORDERED_LIST_PATTERN);
  if (unordered) {
    const [, indent, marker, space, content] = unordered;
    const indentWidth = measureIndentWidth(indent);
    return {
      kind: 'bullet',
      indent,
      indentWidth,
      depth: measureDepth(indentWidth),
      marker,
      orderedNumber: null,
      space,
      prefixLength: indent.length + marker.length + space.length,
      content,
    };
  }

  const ordered = lineText.match(ORDERED_LIST_PATTERN);
  if (ordered) {
    const [, indent, digits, dot, space, content] = ordered;
    const marker = `${digits}${dot}`;
    const indentWidth = measureIndentWidth(indent);
    return {
      kind: 'ordered',
      indent,
      indentWidth,
      depth: measureDepth(indentWidth),
      marker,
      orderedNumber: Number.parseInt(digits, 10),
      space,
      prefixLength: indent.length + marker.length + space.length,
      content,
    };
  }

  return null;
}

function isLineFenced(doc: Text, targetLineNumber: number): boolean {
  let openFence: string | null = null;
  for (let i = 1; i <= targetLineNumber; i++) {
    const match = doc.line(i).text.match(FENCE_PATTERN);
    if (!openFence) {
      if (match) {
        openFence = match[1];
        if (i === targetLineNumber) return true;
      }
    } else {
      if (i === targetLineNumber) return true;
      if (match && match[1][0] === openFence[0] && match[1].length >= openFence.length && !match[2].trim()) {
        openFence = null;
      }
    }
  }
  return false;
}

function findPrecedingSibling(
  doc: Text,
  lineNumber: number,
  targetIndentWidth: number,
): ParsedMarkdownListLine | null {
  for (let i = lineNumber - 1; i >= 1; i--) {
    if (isLineFenced(doc, i)) break;
    const text = doc.line(i).text;
    if (text.trim().length === 0) break;
    const parsed = parseMarkdownListLine(text);
    if (!parsed) {
      const leading = text.match(/^[ \t]*/)?.[0] ?? '';
      if (measureIndentWidth(leading) <= targetIndentWidth) break;
      continue;
    }
    if (parsed.indentWidth === targetIndentWidth) return parsed;
    if (parsed.indentWidth < targetIndentWidth) break;
  }
  return null;
}

function computeOutdentedPrefix(
  doc: Text,
  lineNumber: number,
  parsed: ParsedMarkdownListLine,
): string {
  const nextIndent = outdentIndent(parsed.indent);
  const targetWidth = measureIndentWidth(nextIndent);
  const sibling = findPrecedingSibling(doc, lineNumber, targetWidth);
  if (sibling) {
    if (sibling.kind === 'ordered' && sibling.orderedNumber !== null) {
      return `${sibling.indent}${sibling.orderedNumber + 1}. `;
    }
    if (sibling.kind === 'task') {
      return `${sibling.indent}${sibling.marker} [ ] `;
    }
    return `${sibling.indent}${sibling.marker} `;
  }
  if (parsed.kind === 'task') {
    return `${nextIndent}${parsed.marker} [ ] `;
  }
  return `${nextIndent}${parsed.marker} `;
}

function computeEnterListEdit(state: EditorState): ListEdit | null {
  if (state.readOnly || state.selection.ranges.length !== 1) return null;
  const range = state.selection.main;
  const line = state.doc.lineAt(range.from);
  if (range.to > line.to) return null;
  if (isLineFenced(state.doc, line.number)) return null;
  const parsed = parseMarkdownListLine(line.text);
  if (!parsed) return null;
  const prefixEnd = line.from + parsed.prefixLength;
  if (range.from < prefixEnd) return null;

  if (range.empty && parsed.content.trim().length === 0 && range.from === line.to) {
    if (parsed.indent.length > 0) {
      const newPrefix = computeOutdentedPrefix(state.doc, line.number, parsed);
      return {
        changes: { from: line.from, to: line.to, insert: newPrefix },
        selection: EditorSelection.cursor(line.from + newPrefix.length),
      };
    }
    return {
      changes: { from: line.from, to: line.to, insert: '' },
      selection: EditorSelection.cursor(line.from),
    };
  }

  const nextPrefix = parsed.kind === 'ordered' && parsed.orderedNumber !== null
    ? `${parsed.indent}${parsed.orderedNumber + 1}. `
    : parsed.kind === 'task'
      ? `${parsed.indent}${parsed.marker} [ ] `
      : `${parsed.indent}${parsed.marker} `;
  return {
    changes: { from: range.from, to: range.to, insert: `\n${nextPrefix}` },
    selection: EditorSelection.cursor(range.from + 1 + nextPrefix.length),
  };
}

class ListMarkerWidget extends WidgetType {
  constructor(
    readonly kind: 'bullet' | 'ordered',
    readonly depth: number,
    readonly label: string,
  ) {
    super();
  }

  eq(other: ListMarkerWidget): boolean {
    return this.kind === other.kind && this.depth === other.depth && this.label === other.label;
  }

  toDOM(): HTMLElement {
    if (this.kind === 'bullet') {
      return createSpan({
        cls: 'jp-md-list-marker jp-md-list-bullet',
        attr: {
          'aria-hidden': 'true',
          'data-depth': String(this.depth),
        },
        text: BULLET_GLYPHS[this.depth % BULLET_GLYPHS.length],
      });
    }
    return createSpan({
      cls: 'jp-md-list-marker jp-md-list-number',
      attr: { 'aria-hidden': 'true' },
      text: this.label,
    });
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class TaskCheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }

  eq(other: TaskCheckboxWidget): boolean {
    return this.checked === other.checked;
  }

  toDOM(): HTMLElement {
    const wrapper = createSpan({
      cls: 'jp-md-list-marker jp-md-task-marker',
    });
    const checkbox = wrapper.createEl('input', {
      cls: 'task-list-item-checkbox jp-md-task-checkbox',
      attr: {
        type: 'checkbox',
        tabindex: '-1',
      },
    });
    checkbox.checked = this.checked;
    return wrapper;
  }

  ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click';
  }
}

function isTaskCheckboxTarget(target: EventTarget | null): HTMLInputElement | null {
  if (!target || typeof target !== 'object') return null;
  const el = target as Element;
  if (typeof el.closest !== 'function') return null;
  const hit = el.closest('.jp-md-task-checkbox');
  return hit ? (hit as HTMLInputElement) : null;
}

function toggleTaskAtDOM(view: EditorView, checkbox: HTMLInputElement): boolean {
  if (view.state.readOnly) return false;
  let pos: number;
  try {
    pos = view.posAtDOM(checkbox);
  } catch {
    return false;
  }
  const line = view.state.doc.lineAt(pos);
  if (isLineFenced(view.state.doc, line.number)) return false;
  const parsed = parseMarkdownListLine(line.text);
  if (!parsed || parsed.kind !== 'task') return false;
  const bracketOffset = line.text.indexOf('[', parsed.indent.length + parsed.marker.length);
  if (bracketOffset < 0) return false;
  const checkPos = line.from + bracketOffset + 1;
  const nextChar = parsed.taskChecked ? ' ' : 'x';
  view.dispatch({
    changes: { from: checkPos, to: checkPos + 1, insert: nextChar },
    annotations: listEditAnnotation.of(true),
    userEvent: 'input.task.toggle',
  });
  return true;
}

function buildListDecorations(state: EditorState): ListDecorationState {
  const visual = [];
  const atomic = [];
  let openFence: string | null = null;

  for (let i = 1; i <= state.doc.lines; i++) {
    const line = state.doc.line(i);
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

    const parsed = parseMarkdownListLine(line.text);
    if (!parsed) continue;

    const markerWidth = computeMarkerWidth(parsed);
    const doneClass = parsed.kind === 'task' && parsed.taskChecked ? ' jp-md-task-done' : '';
    visual.push(
      Decoration.line({
        attributes: {
          class: `jp-md-list-line jp-md-list-line--${parsed.kind}${doneClass}`,
          style: `--jp-list-depth: ${parsed.depth}; --jp-list-marker-width: ${markerWidth};`,
        },
      }).range(line.from),
    );
    const replaceRange = Decoration.replace({
      widget: parsed.kind === 'task'
        ? new TaskCheckboxWidget(parsed.taskChecked === true)
        : new ListMarkerWidget(parsed.kind, parsed.depth, parsed.marker),
    }).range(line.from, line.from + parsed.prefixLength);
    visual.push(replaceRange);
    atomic.push(replaceRange);
  }

  return {
    decorations: Decoration.set(visual, true),
    atomic: Decoration.set(atomic, true),
  };
}

function getSelectedListLines(state: EditorState): Array<{
  number: number;
  from: number;
  parsed: ParsedMarkdownListLine;
}> | null {
  if (state.selection.ranges.length !== 1) return null;
  const sel = state.selection.main;
  const startLine = state.doc.lineAt(sel.from);
  let endLine = state.doc.lineAt(sel.to);
  if (sel.to > sel.from && sel.to === endLine.from) {
    endLine = state.doc.line(endLine.number - 1);
  }
  const lines: Array<{ number: number; from: number; parsed: ParsedMarkdownListLine }> = [];
  for (let i = startLine.number; i <= endLine.number; i++) {
    if (isLineFenced(state.doc, i)) return null;
    const line = state.doc.line(i);
    const parsed = parseMarkdownListLine(line.text);
    if (!parsed) return null;
    lines.push({ number: i, from: line.from, parsed });
  }
  return lines;
}

interface LinePrefixUpdate {
  from: number;
  oldPrefixLength: number;
  newPrefixLength: number;
}

function remapSelection(
  state: EditorState,
  selection: { anchor: number; head: number },
  updates: LinePrefixUpdate[],
): SelectionRange {
  const mapPos = (pos: number): number => {
    let shift = 0;
    for (const update of updates) {
      const line = state.doc.lineAt(update.from);
      if (pos > line.to) {
        shift += update.newPrefixLength - update.oldPrefixLength;
        continue;
      }
      if (pos < line.from) break;
      const col = pos - line.from;
      const delta = update.newPrefixLength - update.oldPrefixLength;
      if (col >= update.oldPrefixLength) {
        return pos + shift + delta;
      }
      if (col === 0) {
        return line.from + shift;
      }
      const nextCol = Math.min(update.newPrefixLength, Math.max(0, col + delta));
      return line.from + shift + nextCol;
    }
    return pos + shift;
  };
  return EditorSelection.range(mapPos(selection.anchor), mapPos(selection.head));
}

function continueListOnEnter(view: EditorView): boolean {
  if (view.state.readOnly || view.composing) return false;
  const edit = computeEnterListEdit(view.state);
  if (!edit) return false;
  view.dispatch({
    changes: edit.changes,
    selection: edit.selection,
    annotations: listEditAnnotation.of(true),
    userEvent: 'input.type',
    scrollIntoView: true,
  });
  return true;
}

function backspaceListPrefix(view: EditorView): boolean {
  if (view.state.readOnly || view.composing) return false;
  const { state } = view;
  if (state.selection.ranges.length !== 1) return false;
  const sel = state.selection.main;
  if (!sel.empty) return false;
  const line = state.doc.lineAt(sel.from);
  if (isLineFenced(state.doc, line.number)) return false;
  const parsed = parseMarkdownListLine(line.text);
  if (!parsed) return false;
  const prefixEnd = line.from + parsed.prefixLength;
  if (sel.from !== prefixEnd) return false;

  if (parsed.indent.length > 0) {
    const newPrefix = computeOutdentedPrefix(state.doc, line.number, parsed);
    view.dispatch({
      changes: { from: line.from, to: prefixEnd, insert: newPrefix },
      selection: EditorSelection.cursor(line.from + newPrefix.length),
      annotations: listEditAnnotation.of(true),
      userEvent: 'delete.backward',
      scrollIntoView: true,
    });
    return true;
  }

  view.dispatch({
    changes: { from: line.from, to: prefixEnd, insert: '' },
    selection: EditorSelection.cursor(line.from),
    annotations: listEditAnnotation.of(true),
    userEvent: 'delete.backward',
    scrollIntoView: true,
  });
  return true;
}

function findEffectiveSibling(
  doc: Text,
  lineNumber: number,
  targetIndentWidth: number,
  virtualSiblings: Map<number, ParsedMarkdownListLine>,
): ParsedMarkdownListLine | null {
  const virtual = virtualSiblings.get(targetIndentWidth);
  if (virtual) return virtual;
  return findPrecedingSibling(doc, lineNumber, targetIndentWidth);
}

function indentListLine(view: EditorView): boolean {
  if (view.state.readOnly || view.composing) return false;
  const { state } = view;
  const lines = getSelectedListLines(state);
  if (!lines) return false;
  if (lines.every(item => item.parsed.depth >= MAX_LIST_DEPTH)) return true;

  const changes: ChangeSpec[] = [];
  const updates: LinePrefixUpdate[] = [];
  const virtualSiblings = new Map<number, ParsedMarkdownListLine>();

  for (const item of lines) {
    const { parsed, from, number } = item;
    if (parsed.depth >= MAX_LIST_DEPTH) {
      virtualSiblings.set(parsed.indentWidth, parsed);
      continue;
    }
    const nextIndent = `  ${parsed.indent}`;
    const nextWidth = measureIndentWidth(nextIndent);
    let nextPrefix: string;
    let nextParsed: ParsedMarkdownListLine;
    if (parsed.kind === 'ordered') {
      const sibling = findEffectiveSibling(state.doc, number, nextWidth, virtualSiblings);
      const nextNum = sibling && sibling.kind === 'ordered' && sibling.orderedNumber !== null
        ? sibling.orderedNumber + 1
        : 1;
      const marker = `${nextNum}.`;
      nextPrefix = `${nextIndent}${marker} `;
      nextParsed = {
        ...parsed,
        indent: nextIndent,
        indentWidth: nextWidth,
        depth: measureDepth(nextWidth),
        marker,
        orderedNumber: nextNum,
        prefixLength: nextPrefix.length,
      };
    } else if (parsed.kind === 'task') {
      const checkChar = parsed.taskChecked ? 'x' : ' ';
      nextPrefix = `${nextIndent}${parsed.marker}${parsed.space}[${checkChar}] `;
      nextParsed = {
        ...parsed,
        indent: nextIndent,
        indentWidth: nextWidth,
        depth: measureDepth(nextWidth),
        prefixLength: nextPrefix.length,
      };
    } else {
      nextPrefix = `${nextIndent}${parsed.marker}${parsed.space}`;
      nextParsed = {
        ...parsed,
        indent: nextIndent,
        indentWidth: nextWidth,
        depth: measureDepth(nextWidth),
        prefixLength: nextPrefix.length,
      };
    }
    for (const width of [...virtualSiblings.keys()]) {
      if (width > nextWidth) virtualSiblings.delete(width);
    }
    virtualSiblings.set(nextWidth, nextParsed);
    changes.push({ from, to: from + parsed.prefixLength, insert: nextPrefix });
    updates.push({ from, oldPrefixLength: parsed.prefixLength, newPrefixLength: nextPrefix.length });
  }

  view.dispatch({
    changes,
    selection: remapSelection(state, state.selection.main, updates),
    annotations: listEditAnnotation.of(true),
    userEvent: 'input.indent',
    scrollIntoView: true,
  });
  return true;
}

function outdentListLine(view: EditorView): boolean {
  if (view.state.readOnly || view.composing) return false;
  const { state } = view;
  const lines = getSelectedListLines(state);
  if (!lines || lines.every(item => item.parsed.indent.length === 0)) return false;

  const changes: ChangeSpec[] = [];
  const updates: LinePrefixUpdate[] = [];
  const virtualSiblings = new Map<number, ParsedMarkdownListLine>();

  for (const item of lines) {
    const { parsed, from, number } = item;
    if (parsed.indent.length === 0) {
      virtualSiblings.set(parsed.indentWidth, parsed);
      continue;
    }
    const nextIndent = outdentIndent(parsed.indent);
    const nextWidth = measureIndentWidth(nextIndent);
    let nextPrefix: string;
    let nextParsed: ParsedMarkdownListLine;
    if (parsed.kind === 'ordered') {
      const sibling = findEffectiveSibling(state.doc, number, nextWidth, virtualSiblings);
      const nextNum = sibling && sibling.kind === 'ordered' && sibling.orderedNumber !== null
        ? sibling.orderedNumber + 1
        : (parsed.orderedNumber ?? 1);
      const marker = `${nextNum}.`;
      nextPrefix = `${nextIndent}${marker} `;
      nextParsed = {
        ...parsed,
        indent: nextIndent,
        indentWidth: nextWidth,
        depth: measureDepth(nextWidth),
        marker,
        orderedNumber: nextNum,
        prefixLength: nextPrefix.length,
      };
    } else if (parsed.kind === 'task') {
      const checkChar = parsed.taskChecked ? 'x' : ' ';
      nextPrefix = `${nextIndent}${parsed.marker}${parsed.space}[${checkChar}] `;
      nextParsed = {
        ...parsed,
        indent: nextIndent,
        indentWidth: nextWidth,
        depth: measureDepth(nextWidth),
        prefixLength: nextPrefix.length,
      };
    } else {
      nextPrefix = `${nextIndent}${parsed.marker}${parsed.space}`;
      nextParsed = {
        ...parsed,
        indent: nextIndent,
        indentWidth: nextWidth,
        depth: measureDepth(nextWidth),
        prefixLength: nextPrefix.length,
      };
    }
    for (const width of [...virtualSiblings.keys()]) {
      if (width > nextWidth) virtualSiblings.delete(width);
    }
    virtualSiblings.set(nextWidth, nextParsed);
    changes.push({ from, to: from + parsed.prefixLength, insert: nextPrefix });
    updates.push({ from, oldPrefixLength: parsed.prefixLength, newPrefixLength: nextPrefix.length });
  }

  view.dispatch({
    changes,
    selection: remapSelection(state, state.selection.main, updates),
    annotations: listEditAnnotation.of(true),
    userEvent: 'delete.dedent',
    scrollIntoView: true,
  });
  return true;
}

export function markdownLists(options: MarkdownListsOptions = {}): Extension {
  const listField = StateField.define<ListDecorationState>({
    create: state => buildListDecorations(state),
    update: (current, tr) => (tr.docChanged ? buildListDecorations(tr.state) : current),
    provide: field => [
      EditorView.decorations.from(field, value => value.decorations),
      EditorView.atomicRanges.of(view => view.state.field(field).atomic),
    ],
  });

  const extensions: Extension[] = [
    listField,
    keymap.of([
      { key: 'Enter', run: continueListOnEnter, shift: continueListOnEnter },
      { key: 'Backspace', run: backspaceListPrefix, shift: backspaceListPrefix },
      { key: 'Tab', run: indentListLine },
      { key: 'Shift-Tab', run: outdentListLine },
    ]),
    EditorView.domEventHandlers({
      mousedown: (event, view) => {
        const checkbox = isTaskCheckboxTarget(event.target);
        if (!checkbox) return false;
        event.preventDefault();
        toggleTaskAtDOM(view, checkbox);
        return true;
      },
      click: (event) => {
        if (!isTaskCheckboxTarget(event.target)) return false;
        event.preventDefault();
        return true;
      },
    }),
  ];

  if (options.handleRawNewlineFallback) {
    extensions.push(
      EditorState.transactionFilter.of(tr => {
        if (tr.annotation(listEditAnnotation) || !tr.docChanged) return tr;
        if (tr.isUserEvent('delete.backward') && tr.startState.selection.ranges.length === 1) {
          let deleteCount = 0;
          let delFrom = 0;
          let delTo = 0;
          let delInsert = '';
          tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
            deleteCount += 1;
            delFrom = fromA;
            delTo = toA;
            delInsert = inserted.toString();
          });
          if (deleteCount === 1 && delInsert === '' && delTo > delFrom) {
            const line = tr.startState.doc.lineAt(delFrom);
            if (!isLineFenced(tr.startState.doc, line.number)) {
              const parsed = parseMarkdownListLine(line.text);
              if (
                parsed
                && parsed.indent.length > 0
                && delFrom === line.from
                && delTo === line.from + parsed.prefixLength
              ) {
                const newPrefix = computeOutdentedPrefix(tr.startState.doc, line.number, parsed);
                return {
                  changes: { from: delFrom, to: delTo, insert: newPrefix },
                  selection: EditorSelection.cursor(line.from + newPrefix.length),
                  annotations: listEditAnnotation.of(true),
                  userEvent: 'delete.backward',
                  scrollIntoView: true,
                };
              }
            }
          }
          return tr;
        }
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
        const edit = computeEnterListEdit(tr.startState);
        if (!edit) return tr;
        return {
          changes: edit.changes,
          selection: edit.selection,
          annotations: listEditAnnotation.of(true),
          userEvent: 'input.type',
          scrollIntoView: true,
        };
      }),
    );
  }

  return extensions;
}
