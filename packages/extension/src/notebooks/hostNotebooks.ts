import {
  decodeFilePayload,
  encodeFilePayload,
  HIDE_ALL,
  LOCAL_ORIGIN,
  NO_OUTPUTS,
  writeNotebook,
  writeOutputs,
  type CellOutputs,
  type FileError,
  type ReceivedMessage,
  type Unsubscribe,
} from '@coedit/core';
import { canEdit, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import type { SharedTexts } from '../files/sharedTexts.js';
import type { DocTracker } from '../host/hostFiles.js';
import type { Logger } from '../log/redactingLog.js';
import type { RoomConnection } from '../session/roomConnection.js';
import { NotebookBinding } from './notebookBinding.js';
import { cellDataOf, outputsOf } from './notebookCells.js';

export const NOTEBOOK_SAVE_DELAY_MS = 1_500;
export const MASKER_TTL_MS = 30_000;

export type Mask = (text: string) => string;

export interface HostNotebooksOptions {
  readonly roomId: string;
  readonly connection: RoomConnection;
  readonly texts: SharedTexts;
  readonly log: Logger;
  readonly autoSave: boolean;
  readonly saveDelayMs?: number;
  readonly docs?: DocTracker;
  readonly readMask: () => Promise<Mask>;
  readonly mayRun: (userId: string) => boolean;
  readonly preloaded?: ReadonlyMap<string, Y.Doc>;
}

interface LoadedNotebook {
  readonly fileId: string;
  uri: vscode.Uri;
  readonly doc: Y.Doc;
  binding: NotebookBinding | null;
  readonly published: Map<string, CellOutputs>;
  saveTimer: ReturnType<typeof setTimeout> | null;
}

function ranges(indexes: readonly number[]): { start: number; end: number }[] {
  const sorted = [...new Set(indexes)].sort((left, right) => left - right);
  const result: { start: number; end: number }[] = [];
  for (const index of sorted) {
    const last = result.at(-1);
    if (last?.end === index) {
      last.end = index + 1;
    } else {
      result.push({ start: index, end: index + 1 });
    }
  }
  return result;
}

export class HostNotebooks implements vscode.Disposable {
  private readonly loaded = new Map<string, LoadedNotebook>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly unsubscribes: Unsubscribe[] = [];
  private mask: { readonly value: Promise<Mask>; readonly at: number } | null = null;
  private disposed = false;

  constructor(private readonly options: HostNotebooksOptions) {
    this.unsubscribes.push(
      options.connection.client.onMessage.on((message) => {
        void this.receive(message);
      }),
    );
    this.subscriptions.push(
      vscode.workspace.onDidCloseNotebookDocument((notebook) => {
        for (const file of this.loaded.values()) {
          if (file.binding?.notebook === notebook) {
            void this.rebind(file);
          }
        }
      }),
    );
  }

  has(fileId: string): boolean {
    return this.loaded.has(fileId);
  }

  docOf(fileId: string): Y.Doc | null {
    return this.loaded.get(fileId)?.doc ?? null;
  }

  bindingOf(fileId: string): NotebookBinding | null {
    return this.loaded.get(fileId)?.binding ?? null;
  }

  async open(fileId: string, uri: vscode.Uri): Promise<void> {
    if (this.loaded.has(fileId)) {
      return;
    }
    const pending = this.loading.get(fileId);
    if (pending !== undefined) {
      return pending;
    }
    const loading = this.load(fileId, uri).finally(() => {
      this.loading.delete(fileId);
    });
    this.loading.set(fileId, loading);
    return loading;
  }

  async save(fileId: string): Promise<void> {
    const file = this.loaded.get(fileId);
    if (file === undefined) {
      return;
    }
    if (file.saveTimer !== null) {
      clearTimeout(file.saveTimer);
      file.saveTimer = null;
    }
    await file.binding?.whenIdle();
    const notebook = file.binding?.notebook;
    if (notebook !== undefined && !notebook.isClosed && notebook.isDirty) {
      await notebook.save();
    }
  }

  move(fileId: string, uri: vscode.Uri): void {
    const file = this.loaded.get(fileId);
    if (file === undefined) {
      return;
    }
    file.uri = uri;
    void this.rebind(file);
  }

  close(fileId: string): void {
    const file = this.loaded.get(fileId);
    if (file === undefined) {
      return;
    }
    if (file.saveTimer !== null) {
      clearTimeout(file.saveTimer);
    }
    file.binding?.dispose();
    this.loaded.delete(fileId);
    this.options.connection.registry.unregister(fileId);
    this.options.docs?.removed(fileId);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const fileId of [...this.loaded.keys()]) {
      this.close(fileId);
    }
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
  }

  private async currentMask(): Promise<Mask> {
    const now = Date.now();
    if (this.mask === null || now - this.mask.at > MASKER_TTL_MS) {
      const value = this.options.readMask().catch((): Mask => HIDE_ALL);
      this.mask = { value, at: now };
    }
    return this.mask.value;
  }

  private async load(fileId: string, uri: vscode.Uri): Promise<void> {
    const notebook = await vscode.workspace.openNotebookDocument(uri);
    const mask = await this.currentMask();
    if (this.disposed || this.loaded.has(fileId)) {
      return;
    }
    const doc = this.options.preloaded?.get(fileId) ?? new Y.Doc({ guid: fileId });
    const file: LoadedNotebook = {
      fileId,
      uri,
      doc,
      binding: null,
      published: new Map(),
      saveTimer: null,
    };
    doc.transact(() => {
      writeNotebook(
        doc,
        {
          info: { ...notebook.metadata },
          cells: notebook.getCells().map((cell) => ({
            ...cellDataOf(cell),
            id: '',
            outputs: outputsOf(cell, mask),
          })),
        },
        randomId,
      );
    }, LOCAL_ORIGIN);
    this.loaded.set(fileId, file);
    this.options.connection.registry.register(fileId, doc);
    this.options.docs?.added(fileId, doc);
    await this.bind(file, notebook);
  }

  private async bind(file: LoadedNotebook, notebook: vscode.NotebookDocument): Promise<void> {
    file.binding?.dispose();
    file.binding = await NotebookBinding.attach({
      fileId: file.fileId,
      doc: file.doc,
      notebook,
      texts: this.options.texts,
      writesInfo: true,
      canEdit: () => true,
      onLocalOutputs: (cellId, cell) => {
        void this.publish(file, cellId, cell);
      },
      onRemoteOutputs: (cellIds) => {
        file.doc.transact(() => {
          for (const cellId of cellIds) {
            writeOutputs(file.doc, cellId, file.published.get(cellId) ?? NO_OUTPUTS);
          }
        }, LOCAL_ORIGIN);
      },
      onRemoteChange: () => {
        this.scheduleSave(file);
      },
      onDrift: (reason) => {
        this.options.log.warn(`A shared notebook lost sync (${reason}).`);
      },
    });
    if (this.disposed || this.loaded.get(file.fileId) !== file) {
      file.binding.dispose();
      return;
    }
    const mask = await this.currentMask();
    file.doc.transact(() => {
      for (const cellId of file.binding?.cellIds() ?? []) {
        const cell = file.binding?.cellOf(cellId);
        if (cell !== null && cell !== undefined) {
          const outputs = outputsOf(cell, mask);
          file.published.set(cellId, outputs);
          writeOutputs(file.doc, cellId, outputs);
        }
      }
    }, LOCAL_ORIGIN);
  }

  private async rebind(file: LoadedNotebook): Promise<void> {
    if (this.disposed || this.loaded.get(file.fileId) !== file) {
      return;
    }
    try {
      await this.bind(file, await vscode.workspace.openNotebookDocument(file.uri));
    } catch {
      this.options.log.warn('Could not reopen a shared notebook.');
    }
  }

  private async publish(
    file: LoadedNotebook,
    cellId: string,
    cell: vscode.NotebookCell,
  ): Promise<void> {
    const mask = await this.currentMask();
    if (this.loaded.get(file.fileId) !== file || cell.index === -1) {
      return;
    }
    const outputs = outputsOf(cell, mask);
    file.published.set(cellId, outputs);
    file.doc.transact(() => {
      writeOutputs(file.doc, cellId, outputs);
    }, LOCAL_ORIGIN);
  }

  private scheduleSave(file: LoadedNotebook): void {
    if (!this.options.autoSave) {
      return;
    }
    if (file.saveTimer !== null) {
      clearTimeout(file.saveTimer);
    }
    file.saveTimer = setTimeout(() => {
      file.saveTimer = null;
      void this.save(file.fileId).catch(() => {
        this.options.log.warn('Could not save a shared notebook automatically.');
      });
    }, this.options.saveDelayMs ?? NOTEBOOK_SAVE_DELAY_MS);
  }

  private async receive(message: ReceivedMessage): Promise<void> {
    if (message.docId !== this.options.roomId || message.type !== 'cell-run' || this.disposed) {
      return;
    }
    const payload = decodeFilePayload('cell-run', message.payload);
    if (payload === null) {
      return;
    }
    const error = await this.runCells(message.from, payload.fileId, payload.cellIds);
    this.options.connection.client.send(
      'fs-result',
      this.options.roomId,
      encodeFilePayload(
        'fs-result',
        error === null
          ? { requestId: payload.requestId, ok: true }
          : { requestId: payload.requestId, ok: false, error },
      ),
      message.from,
    );
  }

  async runCells(
    from: string,
    fileId: string,
    cellIds: readonly string[],
  ): Promise<FileError | null> {
    const role = this.options.connection.client.roleOf(from);
    if (role === null || !canEdit(role) || !this.options.mayRun(from)) {
      return 'forbidden';
    }
    const binding = this.loaded.get(fileId)?.binding ?? null;
    if (binding === null) {
      return 'not_found';
    }
    await binding.whenIdle();
    const indexes = cellIds
      .map((cellId) => binding.cellOf(cellId))
      .filter((cell): cell is vscode.NotebookCell => cell !== null)
      .filter((cell) => cell.kind === vscode.NotebookCellKind.Code)
      .map((cell) => cell.index);
    if (indexes.length === 0) {
      return 'not_found';
    }
    try {
      await vscode.commands.executeCommand('notebook.cell.execute', {
        ranges: ranges(indexes),
        document: binding.notebook.uri,
      });
      return null;
    } catch {
      return 'failed';
    }
  }
}
