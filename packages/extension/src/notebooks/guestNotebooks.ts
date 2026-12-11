import { readOutputs } from '@coedit/core';
import * as vscode from 'vscode';
import { EXTENSION_ID } from '../constants.js';
import type { SharedTexts } from '../files/sharedTexts.js';
import { GuestFileError, type GuestFiles } from '../guest/guestFiles.js';
import type { Logger } from '../log/redactingLog.js';
import { TimeoutError } from '../session/timeout.js';
import { NotebookBinding } from './notebookBinding.js';
import { toVscodeOutputs } from './notebookCells.js';

export const HOST_KERNEL_ID = 'coedit-host-kernel';
export const HOST_KERNEL_LABEL = "Host's kernel (CoEdit)";
export const NOTEBOOK_TYPE = 'jupyter-notebook';

export const RUN_MESSAGES = {
  forbidden:
    'The host has not allowed you to run code. Ask them to choose Allow Running Commands for you in the CoEdit participants view.',
  hostAway: 'The host is away, so cells cannot run until they are back.',
  notFound: 'These cells are not in the host’s notebook yet. Try again in a moment.',
  failed: 'The host could not run these cells. They may need to choose a kernel first.',
  timeout: 'The host did not answer. Try again in a moment.',
} as const;

export function runErrorText(error: unknown): string {
  if (error instanceof TimeoutError) {
    return RUN_MESSAGES.timeout;
  }
  if (!(error instanceof GuestFileError)) {
    return RUN_MESSAGES.failed;
  }
  switch (error.code) {
    case 'forbidden':
      return RUN_MESSAGES.forbidden;
    case 'host_away':
      return RUN_MESSAGES.hostAway;
    case 'not_found':
      return RUN_MESSAGES.notFound;
    case 'timeout':
      return RUN_MESSAGES.timeout;
    case 'exists':
    case 'failed':
    case 'invalid_path':
    case 'protected':
    case 'too_large':
      return RUN_MESSAGES.failed;
  }
}

export interface GuestNotebooksOptions {
  readonly files: GuestFiles;
  readonly texts: SharedTexts;
  readonly log: Logger;
  readonly canEdit: () => boolean;
}

export class GuestNotebooks implements vscode.Disposable {
  private readonly bindings = new Map<string, NotebookBinding>();
  private readonly attaching = new Map<string, Promise<NotebookBinding | null>>();
  private readonly selected = new Set<string>();
  private readonly controller: vscode.NotebookController;
  private readonly subscriptions: { dispose(): unknown }[] = [];
  private outputWork: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: GuestNotebooksOptions) {
    this.controller = vscode.notebooks.createNotebookController(
      HOST_KERNEL_ID,
      NOTEBOOK_TYPE,
      HOST_KERNEL_LABEL,
      (cells, notebook) => this.runOnHost(cells, notebook),
    );
    this.controller.description = 'Runs cells on the host’s computer';
    this.controller.supportsExecutionOrder = true;
    this.subscriptions.push(
      this.controller,
      this.controller.onDidChangeSelectedNotebooks(({ notebook, selected }) => {
        const key = notebook.uri.toString();
        if (selected) {
          this.selected.add(key);
          const binding = this.bindings.get(key);
          if (binding !== undefined) {
            this.applyOutputs(binding, binding.cellIds());
          }
        } else {
          this.selected.delete(key);
        }
      }),
      vscode.workspace.onDidOpenNotebookDocument((notebook) => {
        void this.attach(notebook);
      }),
      vscode.workspace.onDidCloseNotebookDocument((notebook) => {
        this.detach(notebook);
      }),
      vscode.window.onDidChangeVisibleNotebookEditors((editors) => {
        for (const editor of editors) {
          void this.selectFor(editor);
        }
      }),
    );
    for (const notebook of vscode.workspace.notebookDocuments) {
      void this.attach(notebook);
    }
  }

  bindingFor(uri: vscode.Uri): NotebookBinding | null {
    return this.bindings.get(uri.toString()) ?? null;
  }

  async attach(notebook: vscode.NotebookDocument): Promise<NotebookBinding | null> {
    const key = notebook.uri.toString();
    const existing = this.bindings.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const pending = this.attaching.get(key);
    if (pending !== undefined) {
      return pending;
    }
    const attaching = this.startAttach(notebook).finally(() => {
      this.attaching.delete(key);
    });
    this.attaching.set(key, attaching);
    return attaching;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const binding of this.bindings.values()) {
      binding.dispose();
    }
    this.bindings.clear();
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }

  private async startAttach(notebook: vscode.NotebookDocument): Promise<NotebookBinding | null> {
    const { files } = this.options;
    const path = files.pathOfUri(notebook.uri);
    const shared = path === null ? null : files.entryAt(path);
    if (shared?.entry.kind !== 'notebook' || shared.entry.protected || this.disposed) {
      return null;
    }
    try {
      const doc = await files.openDoc(shared.fileId);
      if (this.isGone(notebook)) {
        return null;
      }
      const binding = await NotebookBinding.attach({
        fileId: shared.fileId,
        doc,
        notebook,
        texts: this.options.texts,
        writesInfo: false,
        canEdit: this.options.canEdit,
        onRemoteOutputs: (cellIds) => {
          const current = this.bindings.get(notebook.uri.toString());
          if (current !== undefined) {
            this.applyOutputs(current, cellIds);
          }
        },
        onDrift: (reason) => {
          this.options.log.warn(`A shared notebook lost sync (${reason}).`);
        },
      });
      if (this.isGone(notebook)) {
        binding.dispose();
        return null;
      }
      this.bindings.set(notebook.uri.toString(), binding);
      this.controller.updateNotebookAffinity(notebook, vscode.NotebookControllerAffinity.Preferred);
      for (const editor of vscode.window.visibleNotebookEditors) {
        await this.selectFor(editor);
      }
      return binding;
    } catch {
      this.options.log.warn('Could not open a shared notebook.');
      return null;
    }
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  private isGone(notebook: vscode.NotebookDocument): boolean {
    return this.disposed || notebook.isClosed;
  }

  private detach(notebook: vscode.NotebookDocument): void {
    const key = notebook.uri.toString();
    this.bindings.get(key)?.dispose();
    this.bindings.delete(key);
    this.selected.delete(key);
  }

  private async selectFor(editor: vscode.NotebookEditor): Promise<void> {
    const key = editor.notebook.uri.toString();
    if (!this.bindings.has(key) || this.selected.has(key)) {
      return;
    }
    await vscode.commands
      .executeCommand('notebook.selectKernel', {
        notebookEditor: editor,
        id: HOST_KERNEL_ID,
        extension: EXTENSION_ID,
      })
      .then(
        () => undefined,
        () => undefined,
      );
  }

  private applyOutputs(binding: NotebookBinding, cellIds: readonly string[]): void {
    if (!this.selected.has(binding.notebook.uri.toString())) {
      return;
    }
    const ids = [...cellIds];
    this.outputWork = this.outputWork.then(async () => {
      for (const id of ids) {
        const cell = binding.cellOf(id);
        if (cell?.kind !== vscode.NotebookCellKind.Code || this.isDisposed()) {
          continue;
        }
        const outputs = readOutputs(binding.docOf(), id);
        try {
          const execution = this.controller.createNotebookCellExecution(cell);
          if (outputs.executionOrder !== null) {
            execution.executionOrder = outputs.executionOrder;
          }
          execution.start();
          await execution.replaceOutput(toVscodeOutputs(outputs));
          execution.end(outputs.success ?? undefined);
        } catch {
          this.options.log.debug('Could not show the host’s output for a cell.');
        }
      }
    });
  }

  private async runOnHost(
    cells: vscode.NotebookCell[],
    notebook: vscode.NotebookDocument,
  ): Promise<void> {
    const binding = this.bindings.get(notebook.uri.toString());
    if (binding === undefined) {
      return;
    }
    await binding.whenIdle();
    const ids = cells.map((cell) => binding.idOf(cell)).filter((id): id is string => id !== null);
    if (ids.length === 0) {
      return;
    }
    try {
      await this.options.files.runCells(binding.fileId, ids);
    } catch (error) {
      void vscode.window.showWarningMessage(runErrorText(error));
    }
  }
}
