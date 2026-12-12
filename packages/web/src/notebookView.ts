import type { ViewUpdate } from '@codemirror/view';
import {
  cellIds,
  cellSource,
  deleteCells,
  insertCells,
  observeNotebook,
  readCell,
  readOutputs,
  type CellKind,
} from '@coedit/core';
import { randomId } from '@coedit/protocol';
import type * as Y from 'yjs';
import { button, el } from './dom.js';
import { createEditor, type EditorHandle, type RemoteMark } from './editor.js';
import { cellPath } from './languages.js';
import { bestItem, cellRunErrorText, outputView } from './tools/toolText.js';
import { HostRequestError } from './webGuest.js';

export interface NotebookViewOptions {
  readonly parent: HTMLElement;
  readonly doc: Y.Doc;
  readonly styleNonce: string | null;
  readonly readOnly: boolean;
  readonly canRun: () => boolean;
  readonly run: (cellIds: readonly string[]) => Promise<void>;
  readonly onActivity: (cellText: Y.Text, update: ViewUpdate) => void;
  readonly onError: (message: string) => void;
}

interface CellView {
  readonly id: string;
  readonly kind: CellKind;
  readonly language: string;
  readonly element: HTMLElement;
  readonly editor: EditorHandle;
  readonly outputs: HTMLElement;
  readonly order: HTMLElement;
}

export class NotebookView {
  private readonly cells = new Map<string, CellView>();
  private readonly list = el('div', { className: 'notebook' });
  private readonly addBar = el(
    'div',
    { className: 'notebook-add' },
    button('+ Code', () => {
      this.add(cellIds(this.options.doc).at(-1) ?? null, 'code');
    }),
    button('+ Markdown', () => {
      this.add(cellIds(this.options.doc).at(-1) ?? null, 'markup');
    }),
  );
  private readonly stopObserving: () => void;
  private readOnly: boolean;

  constructor(private readonly options: NotebookViewOptions) {
    this.readOnly = options.readOnly;
    options.parent.append(this.list);
    this.rebuild();
    this.stopObserving = observeNotebook(options.doc, (change) => {
      if (change.order) {
        this.rebuild();
        return;
      }
      if (change.cells.size > 0) {
        this.rebuild();
      }
      for (const id of change.outputs) {
        const view = this.cells.get(id);
        if (view !== undefined) {
          this.renderOutputs(view);
        }
      }
    });
  }

  cellTexts(): { readonly text: Y.Text; readonly editor: EditorHandle }[] {
    return [...this.cells.values()].flatMap((view) => {
      const text = cellSource(this.options.doc, view.id);
      return text === null ? [] : [{ text, editor: view.editor }];
    });
  }

  setRemote(marksFor: (text: Y.Text) => RemoteMark[]): void {
    for (const { text, editor } of this.cellTexts()) {
      editor.setRemote(marksFor(text));
    }
  }

  setReadOnly(readOnly: boolean): void {
    if (readOnly !== this.readOnly) {
      this.readOnly = readOnly;
      this.rebuild(true);
    }
  }

  revealText(text: Y.Text, index: number): EditorHandle | null {
    const found = this.cellTexts().find((entry) => entry.text === text);
    if (found === undefined) {
      return null;
    }
    found.editor.view.dom.scrollIntoView({ block: 'center' });
    found.editor.reveal(index);
    return found.editor;
  }

  destroy(): void {
    this.stopObserving();
    for (const view of this.cells.values()) {
      view.editor.destroy();
    }
    this.cells.clear();
    this.list.remove();
  }

  private rebuild(force = false): void {
    const ids = cellIds(this.options.doc);
    const wanted = new Set(ids);
    for (const [id, view] of [...this.cells]) {
      const data = readCell(this.options.doc, id);
      const stale =
        force || !wanted.has(id) || data?.kind !== view.kind || data.language !== view.language;
      if (stale) {
        view.editor.destroy();
        view.element.remove();
        this.cells.delete(id);
      }
    }
    const elements: HTMLElement[] = [];
    for (const id of ids) {
      let view = this.cells.get(id) ?? null;
      if (view === null) {
        view = this.cellView(id);
        if (view === null) {
          continue;
        }
        this.cells.set(id, view);
        this.renderOutputs(view);
      }
      elements.push(view.element);
    }
    this.addBar.hidden = this.readOnly;
    elements.push(this.addBar);
    for (const [index, element] of elements.entries()) {
      const present = this.list.children.item(index);
      if (present !== element) {
        this.list.insertBefore(element, present);
      }
    }
    while (this.list.children.length > elements.length) {
      this.list.lastElementChild?.remove();
    }
  }

  private cellView(id: string): CellView | null {
    const data = readCell(this.options.doc, id);
    const text = cellSource(this.options.doc, id);
    if (data === null || text === null) {
      return null;
    }
    const header = el('div', { className: 'cell-header' });
    const order = el('span', { className: 'cell-order' });
    const body = el('div', { className: 'cell-editor' });
    const outputs = el('div', { className: 'cell-outputs' });
    const element = el('article', { className: `cell ${data.kind}` }, header, body, outputs);
    header.append(
      order,
      el('span', { className: 'meta', text: data.kind === 'code' ? data.language : 'Markdown' }),
    );
    if (data.kind === 'code' && this.options.canRun()) {
      header.append(
        button('Run', () => {
          this.run([id]);
        }),
      );
    }
    if (!this.readOnly) {
      header.append(
        button('Add below', () => {
          this.add(id, data.kind);
        }),
        button('Delete', () => {
          deleteCells(this.options.doc, [id]);
        }),
      );
    }
    const editor = createEditor({
      parent: body,
      styleNonce: this.options.styleNonce,
      text,
      path: data.kind === 'code' ? cellPath(data.language) : 'cell.md',
      readOnly: this.readOnly,
      onActivity: (update) => {
        this.options.onActivity(text, update);
      },
      onLockRefused: () => undefined,
    });
    return { id, kind: data.kind, language: data.language, element, editor, outputs, order };
  }

  private renderOutputs(view: CellView): void {
    const outputs = readOutputs(this.options.doc, view.id);
    view.order.textContent =
      view.kind === 'code'
        ? `[${outputs.executionOrder === null ? ' ' : String(outputs.executionOrder)}]`
        : '';
    view.element.classList.toggle('failed', outputs.success === false);
    view.outputs.replaceChildren(
      ...outputs.outputs.flatMap((output) => {
        const item = bestItem(output.items);
        if (item === null) {
          return [];
        }
        const shown = outputView(item);
        return [el('pre', { className: `cell-output ${shown.kind}`, text: shown.text })];
      }),
    );
  }

  private add(after: string | null, kind: CellKind): void {
    const language = kind === 'code' ? this.codeLanguage() : 'markdown';
    insertCells(this.options.doc, after, [{ kind, language, source: '', metadata: {} }], randomId);
  }

  private codeLanguage(): string {
    for (const view of this.cells.values()) {
      if (view.kind === 'code') {
        return view.language;
      }
    }
    return 'python';
  }

  private run(ids: readonly string[]): void {
    this.options.run(ids).catch((error: unknown) => {
      this.options.onError(
        error instanceof HostRequestError
          ? cellRunErrorText(error.code)
          : 'The host could not run these cells.',
      );
    });
  }
}
