import {
  cellIds,
  cellSource,
  deleteCells,
  insertCells,
  LOCAL_ORIGIN,
  normaliseOrder,
  observeNotebook,
  placeCells,
  readCell,
  readOutputs,
  setCellLanguage,
  setCellMetadata,
  writeInfo,
  type CellData,
  type StructureChange,
} from '@coedit/core';
import { randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import type * as Y from 'yjs';
import type { SharedTexts } from '../files/sharedTexts.js';
import { cellDataOf, kindOf, sameMetadata, toCellData } from './notebookCells.js';
import { stableIds } from './stableIds.js';

export const SETTLE_MS = 1_000;

export interface NotebookBindingOptions {
  readonly fileId: string;
  readonly doc: Y.Doc;
  readonly notebook: vscode.NotebookDocument;
  readonly texts: SharedTexts;
  readonly writesInfo: boolean;
  readonly canEdit: () => boolean;
  readonly onLocalOutputs?: (cellId: string, cell: vscode.NotebookCell) => void;
  readonly onRemoteOutputs?: (cellIds: readonly string[]) => void;
  readonly onRemoteChange?: () => void;
  readonly onDrift?: (reason: string) => void;
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => right[index] === id);
}

export class NotebookBinding implements vscode.Disposable {
  private mirror: string[] = [];
  private readonly uris = new Map<string, vscode.Uri>();
  private readonly ids = new Map<string, string>();
  private applying = false;
  private broken = false;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly stopObserving: () => void;
  private readonly subscriptions: vscode.Disposable[];

  private constructor(private readonly options: NotebookBindingOptions) {
    this.stopObserving = observeNotebook(options.doc, (change) => {
      this.onDocChange(change);
    });
    this.subscriptions = [
      vscode.workspace.onDidChangeNotebookDocument((event) => {
        if (event.notebook === options.notebook) {
          this.onNotebookChange(event);
        }
      }),
      vscode.workspace.onDidOpenTextDocument((document) => {
        const id = this.ids.get(document.uri.toString());
        if (id !== undefined && !this.applying) {
          this.writeLocal(() => {
            setCellLanguage(options.doc, id, document.languageId);
          });
        }
      }),
    ];
  }

  static async attach(options: NotebookBindingOptions): Promise<NotebookBinding> {
    const binding = new NotebookBinding(options);
    await binding.run(() => binding.start());
    return binding;
  }

  get notebook(): vscode.NotebookDocument {
    return this.options.notebook;
  }

  get fileId(): string {
    return this.options.fileId;
  }

  docOf(): Y.Doc {
    return this.options.doc;
  }

  idOf(cell: vscode.NotebookCell): string | null {
    return this.ids.get(cell.document.uri.toString()) ?? null;
  }

  cellOf(id: string): vscode.NotebookCell | null {
    const index = this.mirror.indexOf(id);
    return index === -1 || index >= this.options.notebook.cellCount
      ? null
      : this.options.notebook.cellAt(index);
  }

  cellIds(): readonly string[] {
    return this.mirror;
  }

  whenIdle(): Promise<void> {
    return this.queue;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stopObserving();
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    for (const id of [...this.uris.keys()]) {
      this.untrack(id);
    }
  }

  private run(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(async () => {
      if (!this.disposed) {
        await work();
      }
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private writeLocal(work: () => void): void {
    this.options.doc.transact(work, LOCAL_ORIGIN);
  }

  private async start(): Promise<void> {
    this.writeLocal(() => {
      normaliseOrder(this.options.doc);
    });
    const ids = cellIds(this.options.doc);
    const { notebook } = this.options;
    const matches =
      notebook.cellCount === ids.length &&
      ids.every(
        (id, index) => readCell(this.options.doc, id)?.kind === kindOf(notebook.cellAt(index)),
      );
    if (matches) {
      this.retrack(ids, 0, ids.length);
      this.mirror = ids;
      return;
    }
    await this.replaceAll();
  }

  private track(id: string, cell: vscode.NotebookCell): void {
    const previous = this.uris.get(id);
    if (previous?.toString() === cell.document.uri.toString()) {
      return;
    }
    if (previous !== undefined) {
      this.untrack(id);
    }
    this.uris.set(id, cell.document.uri);
    this.ids.set(cell.document.uri.toString(), id);
    const text = cellSource(this.options.doc, id);
    if (text === null) {
      return;
    }
    this.options.texts.addCell(this.options.fileId, cell.document.uri, text);
    if (cell.document.eol === vscode.EndOfLine.CRLF) {
      const edit = new vscode.WorkspaceEdit();
      edit.set(cell.document.uri, [vscode.TextEdit.setEndOfLine(vscode.EndOfLine.LF)]);
      void vscode.workspace.applyEdit(edit).then(
        () => undefined,
        () => undefined,
      );
    }
    const language = readCell(this.options.doc, id)?.language;
    if (language !== undefined && language !== cell.document.languageId) {
      void vscode.languages.setTextDocumentLanguage(cell.document, language).then(
        () => undefined,
        () => undefined,
      );
    }
  }

  private untrack(id: string): void {
    const uri = this.uris.get(id);
    if (uri === undefined) {
      return;
    }
    this.uris.delete(id);
    this.ids.delete(uri.toString());
    this.options.texts.removeCell(uri);
  }

  private retrack(ids: readonly string[], from: number, to: number): void {
    for (let index = from; index < to; index += 1) {
      const id = ids[index];
      if (id !== undefined && index < this.options.notebook.cellCount) {
        this.track(id, this.options.notebook.cellAt(index));
      }
    }
  }

  private cellData(id: string): vscode.NotebookCellData {
    const cell: CellData = readCell(this.options.doc, id) ?? {
      kind: 'code',
      language: 'plaintext',
      source: '',
      metadata: {},
    };
    return toCellData(cell, readOutputs(this.options.doc, id));
  }

  private async edit(edits: vscode.NotebookEdit[]): Promise<boolean> {
    const edit = new vscode.WorkspaceEdit();
    edit.set(this.options.notebook.uri, edits);
    const before = this.options.notebook.version;
    this.applying = true;
    try {
      const applied = await vscode.workspace.applyEdit(edit);
      return applied && (await this.caughtUp(before));
    } finally {
      this.applying = false;
    }
  }

  private async caughtUp(version: number): Promise<boolean> {
    const deadline = Date.now() + SETTLE_MS;
    while (this.options.notebook.version === version) {
      if (Date.now() >= deadline || this.disposed) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return true;
  }

  private async settled(count: number): Promise<boolean> {
    const deadline = Date.now() + SETTLE_MS;
    while (this.options.notebook.cellCount !== count) {
      if (Date.now() >= deadline || this.disposed) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return true;
  }

  private async replaceAll(): Promise<void> {
    const ids = cellIds(this.options.doc);
    for (const id of [...this.uris.keys()]) {
      this.untrack(id);
    }
    const { notebook } = this.options;
    const applied = await this.edit([
      vscode.NotebookEdit.replaceCells(
        new vscode.NotebookRange(0, notebook.cellCount),
        ids.map((id) => this.cellData(id)),
      ),
    ]);
    if (!applied || !(await this.settled(ids.length))) {
      this.mirror = [];
      this.broken = true;
      this.options.onDrift?.('replace_failed');
      return;
    }
    this.broken = false;
    this.mirror = ids;
    this.retrack(ids, 0, ids.length);
  }

  private onDocChange(change: StructureChange): void {
    if (this.disposed || change.origin === LOCAL_ORIGIN) {
      return;
    }
    if (!change.local) {
      this.options.onRemoteChange?.();
    }
    if (change.order) {
      void this.run(() => this.syncFromDoc());
    }
    if (change.cells.size > 0) {
      const cells = [...change.cells];
      void this.run(() => this.applyCellSettings(cells));
    }
    if (change.outputs.size > 0 && !change.local) {
      this.options.onRemoteOutputs?.([...change.outputs]);
    }
  }

  private async syncFromDoc(): Promise<void> {
    if (this.broken) {
      await this.replaceAll();
      return;
    }
    const desired = cellIds(this.options.doc);
    const current = this.mirror;
    if (sameList(desired, current)) {
      return;
    }
    let prefix = 0;
    while (
      prefix < current.length &&
      prefix < desired.length &&
      current[prefix] === desired[prefix]
    ) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < current.length - prefix &&
      suffix < desired.length - prefix &&
      current[current.length - 1 - suffix] === desired[desired.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const removed = current.slice(prefix, current.length - suffix);
    const added = desired.slice(prefix, desired.length - suffix);
    const applied = await this.edit([
      vscode.NotebookEdit.replaceCells(
        new vscode.NotebookRange(prefix, prefix + removed.length),
        added.map((id) => this.cellData(id)),
      ),
    ]);
    if (!applied || !(await this.settled(desired.length))) {
      await this.replaceAll();
      return;
    }
    for (const id of removed) {
      this.untrack(id);
    }
    this.mirror = [
      ...current.slice(0, prefix),
      ...added,
      ...current.slice(current.length - suffix),
    ];
    this.retrack(this.mirror, prefix, prefix + added.length);
    this.reconcileLocal();
    if (!sameList(cellIds(this.options.doc), this.mirror)) {
      await this.syncFromDoc();
    }
  }

  private async applyCellSettings(ids: readonly string[]): Promise<void> {
    const edits: vscode.NotebookEdit[] = [];
    for (const id of ids) {
      const cell = this.cellOf(id);
      const data = readCell(this.options.doc, id);
      if (cell === null || data === null) {
        continue;
      }
      if (data.language !== cell.document.languageId) {
        await vscode.languages.setTextDocumentLanguage(cell.document, data.language).then(
          () => undefined,
          () => undefined,
        );
      }
      if (!sameMetadata(data.metadata, { ...cell.metadata })) {
        edits.push(vscode.NotebookEdit.updateCellMetadata(cell.index, data.metadata));
      }
    }
    if (edits.length > 0) {
      await this.edit(edits);
    }
  }

  private onNotebookChange(event: vscode.NotebookDocumentChangeEvent): void {
    if (this.disposed) {
      return;
    }
    if (event.contentChanges.length > 0) {
      void this.run(() => {
        this.reconcileLocal();
        return Promise.resolve();
      });
    }
    if (event.metadata !== undefined && this.options.writesInfo && !this.applying) {
      this.writeLocal(() => {
        writeInfo(this.options.doc, { ...this.options.notebook.metadata });
      });
    }
    for (const change of event.cellChanges) {
      const id = this.idOf(change.cell);
      if (id === null) {
        continue;
      }
      if (change.metadata !== undefined && !this.applying && this.options.canEdit()) {
        this.writeLocal(() => {
          setCellMetadata(this.options.doc, id, { ...change.cell.metadata });
        });
      }
      if (change.outputs !== undefined || change.executionSummary !== undefined) {
        this.options.onLocalOutputs?.(id, change.cell);
      }
    }
  }

  private reconcileLocal(): void {
    const { notebook, doc } = this.options;
    if (this.broken) {
      return;
    }
    const cells = notebook.getCells();
    const seen = cells.map((cell) => this.ids.get(cell.document.uri.toString()) ?? null);
    if (
      sameList(
        seen.map((id) => id ?? ''),
        this.mirror,
      )
    ) {
      return;
    }
    if (!this.options.canEdit()) {
      void this.run(() => this.replaceAll());
      return;
    }
    const present = new Set(seen.filter((id): id is string => id !== null));
    const deleted = this.mirror.filter((id) => !present.has(id));
    const order = new Map(this.mirror.map((id, index) => [id, index]));
    const known = seen
      .map((id, index) => ({ id, index }))
      .filter((entry): entry is { id: string; index: number } => entry.id !== null);
    const kept = stableIds(known.map(({ id }) => order.get(id) ?? 0));
    const result: string[] = [];
    this.writeLocal(() => {
      deleteCells(doc, deleted);
      let previous: string | null = null;
      let knownIndex = 0;
      let index = 0;
      while (index < cells.length) {
        const id = seen[index] ?? null;
        if (id !== null) {
          if (!kept.has(knownIndex)) {
            placeCells(doc, previous, [id]);
          }
          knownIndex += 1;
          result.push(id);
          previous = id;
          index += 1;
          continue;
        }
        const fresh: vscode.NotebookCell[] = [];
        while (index < cells.length && seen[index] === null) {
          const cell = cells[index];
          if (cell !== undefined) {
            fresh.push(cell);
          }
          index += 1;
        }
        const created = insertCells(doc, previous, fresh.map(cellDataOf), randomId);
        result.push(...created);
        previous = created.at(-1) ?? previous;
      }
    });
    for (const id of deleted) {
      this.untrack(id);
    }
    if (result.length !== cells.length) {
      this.options.onDrift?.('too_many_cells');
      void this.run(() => this.replaceAll());
      return;
    }
    this.mirror = result;
    this.retrack(result, 0, result.length);
    for (const [index, id] of result.entries()) {
      const cell = cells[index];
      if (cell !== undefined && seen[index] === null) {
        this.options.onLocalOutputs?.(id, cell);
      }
    }
  }
}
