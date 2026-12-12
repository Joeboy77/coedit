import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import {
  bracketMatching,
  defaultHighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import {
  Compartment,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
  type Transaction,
} from '@codemirror/state';
import {
  Decoration,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { editTouches } from '@coedit/core';
import { yCollab, ySyncAnnotation, yUndoManagerKeymap } from 'y-codemirror.next';
import * as Y from 'yjs';
import { languageOf, languageSupport } from './languages.js';

export interface RemoteMark {
  readonly from: number;
  readonly to: number;
  readonly head: number;
  readonly color: number;
  readonly name: string;
}

export interface LockBand {
  readonly from: number;
  readonly to: number;
  readonly color: number;
  readonly label: string;
}

export interface SuggestionMark {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
  readonly color: number;
  readonly label: string;
  readonly own: boolean;
}

export interface EditorHandle {
  readonly view: EditorView;
  readonly text: Y.Text;
  setRemote(marks: readonly RemoteMark[]): void;
  setLocks(locks: readonly LockBand[]): void;
  setReadOnly(readOnly: boolean): void;
  setCommentLines(lines: readonly number[]): void;
  setSuggestions(marks: readonly SuggestionMark[]): void;
  setLineMarks(kind: LineMarkKind, marks: readonly LineMark[]): void;
  reveal(index: number): void;
  revealLine(line: number): void;
  destroy(): void;
}

export const LINE_MARK_KINDS = ['failure', 'breakpoint', 'paused'] as const;
export type LineMarkKind = (typeof LINE_MARK_KINDS)[number];

export interface LineMark {
  readonly line: number;
  readonly title: string;
}

export interface EditorOptions {
  readonly parent: HTMLElement;
  readonly styleNonce: string | null;
  readonly text: Y.Text;
  readonly path: string;
  readonly readOnly: boolean;
  readonly onActivity: (update: ViewUpdate) => void;
  readonly onLockRefused: () => void;
}

const setRemoteEffect = StateEffect.define<readonly RemoteMark[]>();
const setLocksEffect = StateEffect.define<readonly LockBand[]>();
const setCommentsEffect = StateEffect.define<readonly number[]>();
const setSuggestionsEffect = StateEffect.define<readonly SuggestionMark[]>();
const setLineMarksEffect = StateEffect.define<{
  readonly kind: LineMarkKind;
  readonly marks: readonly LineMark[];
}>();

class InsertWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly color: number,
    readonly label: string,
  ) {
    super();
  }

  override eq(other: InsertWidget): boolean {
    return other.text === this.text && other.color === this.color && other.label === this.label;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = `cm-suggest-added coedit-color-${String(this.color)}`;
    span.textContent = this.text === '' ? '⌫' : this.text;
    span.title = this.label;
    return span;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function suggestionDecorations(marks: readonly SuggestionMark[], length: number): DecorationSet {
  const ranges = marks.flatMap((mark) => {
    const from = clamp(mark.from, length);
    const to = clamp(Math.max(mark.from, mark.to), length);
    if (mark.own) {
      return from === to
        ? [Decoration.widget({ widget: new InsertWidget('', 0, mark.label), side: 1 }).range(from)]
        : [
            Decoration.mark({
              class: 'cm-suggest-own',
              attributes: { title: mark.label },
            }).range(from, to),
          ];
    }
    const insert = Decoration.widget({
      widget: new InsertWidget(mark.insert, mark.color, mark.label),
      side: 1,
    }).range(to);
    return from === to
      ? [insert]
      : [
          Decoration.mark({
            class: 'cm-suggest-removed',
            attributes: { title: mark.label },
          }).range(from, to),
          ...(mark.insert === '' ? [] : [insert]),
        ];
  });
  return Decoration.set(ranges, true);
}

const suggestionsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, transaction) => {
    let next = value.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(setSuggestionsEffect)) {
        next = suggestionDecorations(effect.value, transaction.state.doc.length);
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

class CaretWidget extends WidgetType {
  constructor(
    readonly color: number,
    readonly name: string,
  ) {
    super();
  }

  override eq(other: CaretWidget): boolean {
    return other.color === this.color && other.name === this.name;
  }

  toDOM(): HTMLElement {
    const caret = document.createElement('span');
    caret.className = `cm-remote-caret coedit-color-${String(this.color)}`;
    const label = document.createElement('span');
    label.className = 'cm-remote-label';
    label.textContent = this.name;
    caret.append(label);
    return caret;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class LockLabel extends WidgetType {
  constructor(readonly label: string) {
    super();
  }

  override eq(other: LockLabel): boolean {
    return other.label === this.label;
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-lock-label';
    span.textContent = this.label;
    return span;
  }
}

function clamp(value: number, length: number): number {
  return Math.max(0, Math.min(value, length));
}

function remoteDecorations(marks: readonly RemoteMark[], length: number): DecorationSet {
  const ranges = marks.flatMap((mark) => {
    const from = clamp(Math.min(mark.from, mark.to), length);
    const to = clamp(Math.max(mark.from, mark.to), length);
    const head = clamp(mark.head, length);
    const caret = Decoration.widget({
      widget: new CaretWidget(mark.color, mark.name),
      side: 1,
    }).range(head);
    return from === to
      ? [caret]
      : [
          Decoration.mark({
            class: `cm-remote-selection coedit-color-${String(mark.color)}`,
          }).range(from, to),
          caret,
        ];
  });
  return Decoration.set(ranges, true);
}

const remoteField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, transaction) => {
    let next = value.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(setRemoteEffect)) {
        next = remoteDecorations(effect.value, transaction.state.doc.length);
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const lockRangesField = StateField.define<readonly LockBand[]>({
  create: () => [],
  update: (value, transaction) => {
    for (const effect of transaction.effects) {
      if (effect.is(setLocksEffect)) {
        return effect.value;
      }
    }
    return value.map((lock) => ({
      ...lock,
      from: transaction.changes.mapPos(lock.from, 1),
      to: transaction.changes.mapPos(lock.to, -1),
    }));
  },
  provide: (field) =>
    EditorView.decorations.from(field, (locks) => (view: EditorView) => {
      const builder = new RangeSetBuilder<Decoration>();
      const { doc } = view.state;
      const lines: { at: number; decoration: Decoration }[] = [];
      for (const lock of locks) {
        const first = doc.lineAt(clamp(lock.from, doc.length));
        const last = doc.lineAt(clamp(Math.max(lock.from, lock.to - 1), doc.length));
        for (let number = first.number; number <= last.number; number += 1) {
          lines.push({
            at: doc.line(number).from,
            decoration: Decoration.line({
              class: `cm-locked-line coedit-color-${String(lock.color)}`,
            }),
          });
        }
        lines.push({
          at: last.to,
          decoration: Decoration.widget({ widget: new LockLabel(lock.label), side: 1 }),
        });
      }
      lines.sort((first, second) => first.at - second.at);
      for (const line of lines) {
        builder.add(line.at, line.at, line.decoration);
      }
      return builder.finish();
    }),
});

const commentLinesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, transaction) => {
    let next = value.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(setCommentsEffect)) {
        const { doc } = transaction.state;
        next = Decoration.set(
          [...new Set(effect.value)]
            .filter((line) => line >= 1 && line <= doc.lines)
            .sort((first, second) => first - second)
            .map((line) =>
              Decoration.line({ class: 'cm-commented-line' }).range(doc.line(line).from),
            ),
        );
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

type LineMarks = Readonly<Record<LineMarkKind, readonly LineMark[]>>;

const noLineMarks: LineMarks = { failure: [], breakpoint: [], paused: [] };

const lineMarksField = StateField.define<LineMarks>({
  create: () => noLineMarks,
  update: (value, transaction) => {
    let next = value;
    for (const effect of transaction.effects) {
      if (effect.is(setLineMarksEffect)) {
        next = { ...next, [effect.value.kind]: effect.value.marks };
      }
    }
    return next;
  },
  provide: (field) =>
    EditorView.decorations.from(field, (marks) => (view: EditorView) => {
      const { doc } = view.state;
      const ranges = LINE_MARK_KINDS.flatMap((kind) =>
        marks[kind]
          .filter((mark) => mark.line >= 1 && mark.line <= doc.lines)
          .map((mark) =>
            Decoration.line({
              class: `cm-line-${kind}`,
              attributes: { title: mark.title },
            }).range(doc.line(mark.line).from),
          ),
      );
      return Decoration.set(ranges, true);
    }),
});

function touchesLock(transaction: Transaction, locks: readonly LockBand[]): boolean {
  let touched = false;
  transaction.changes.iterChanges((fromA, toA) => {
    const edit = { offset: fromA, deleteLength: toA - fromA };
    if (locks.some((lock) => editTouches({ from: lock.from, to: lock.to }, edit))) {
      touched = true;
    }
  });
  return touched;
}

export function createEditor(options: EditorOptions): EditorHandle {
  const readOnly = new Compartment();
  const undoManager = new Y.UndoManager(options.text);
  const lockGuard = EditorState.transactionFilter.of((transaction) => {
    if (!transaction.docChanged || transaction.annotation(ySyncAnnotation) !== undefined) {
      return transaction;
    }
    if (touchesLock(transaction, transaction.startState.field(lockRangesField))) {
      queueMicrotask(options.onLockRefused);
      return [];
    }
    return transaction;
  });
  const extensions: Extension[] = [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightActiveLine(),
    drawSelection(),
    indentOnInput(),
    bracketMatching(),
    highlightSelectionMatches(),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    keymap.of([...yUndoManagerKeymap, ...defaultKeymap, ...searchKeymap, indentWithTab]),
    languageSupport(languageOf(options.path)),
    yCollab(options.text, null, { undoManager }),
    readOnly.of(EditorState.readOnly.of(options.readOnly)),
    remoteField,
    lockRangesField,
    commentLinesField,
    lineMarksField,
    suggestionsField,
    lockGuard,
    EditorView.updateListener.of(options.onActivity),
    ...(options.styleNonce === null ? [] : [EditorView.cspNonce.of(options.styleNonce)]),
  ];
  const view = new EditorView({
    parent: options.parent,
    state: EditorState.create({ doc: options.text.toJSON(), extensions }),
  });
  return {
    view,
    text: options.text,
    setRemote: (marks) => {
      view.dispatch({ effects: setRemoteEffect.of(marks) });
    },
    setLocks: (locks) => {
      view.dispatch({ effects: setLocksEffect.of(locks) });
    },
    setReadOnly: (value) => {
      view.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(value)) });
    },
    setCommentLines: (lines) => {
      view.dispatch({ effects: setCommentsEffect.of(lines) });
    },
    setSuggestions: (marks) => {
      view.dispatch({ effects: setSuggestionsEffect.of(marks) });
    },
    setLineMarks: (kind, marks) => {
      view.dispatch({ effects: setLineMarksEffect.of({ kind, marks }) });
    },
    revealLine: (line) => {
      const { doc } = view.state;
      const target = doc.line(Math.max(1, Math.min(line, doc.lines)));
      view.dispatch({
        selection: { anchor: target.from },
        effects: EditorView.scrollIntoView(target.from, { y: 'center' }),
      });
    },
    reveal: (index) => {
      view.dispatch({
        effects: EditorView.scrollIntoView(clamp(index, view.state.doc.length), { y: 'center' }),
      });
    },
    destroy: () => {
      view.destroy();
      undoManager.destroy();
    },
  };
}
