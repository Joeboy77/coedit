import { Emitter, UserUndo } from '@coedit/core';
import * as vscode from 'vscode';
import type * as Y from 'yjs';
import type { Logger } from '../log/redactingLog.js';
import { DocumentBinding, type EditExtent } from './documentBinding.js';
import { VscodeBoundDocument } from './vscodeDocument.js';

export interface BoundText {
  readonly text: Y.Text;
  readonly binding: DocumentBinding;
  readonly undo: UserUndo;
}

export type EditGuard = (uri: vscode.Uri, edit: EditExtent) => boolean;

export class DocumentBindings implements vscode.Disposable {
  readonly onDidChange = new Emitter<undefined>();
  private readonly tracked = new Map<string, Y.Text>();
  private readonly unguarded = new Set<string>();
  private readonly active = new Map<string, BoundText>();
  private readonly subscriptions: vscode.Disposable[];
  private guard: EditGuard | null = null;

  constructor(private readonly log: Logger) {
    this.subscriptions = [
      vscode.workspace.onDidOpenTextDocument((document) => {
        this.bindIfTracked(document);
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        this.unbind(document.uri.toString());
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        this.active
          .get(event.document.uri.toString())
          ?.binding.handleDocumentChange(event.contentChanges, event.document.version);
      }),
    ];
  }

  track(uri: vscode.Uri, text: Y.Text, options: { readonly guarded?: boolean } = {}): void {
    const key = uri.toString();
    this.tracked.set(key, text);
    if (options.guarded === false) {
      this.unguarded.add(key);
    } else {
      this.unguarded.delete(key);
    }
    const open = vscode.workspace.textDocuments.find((document) => document.uri.toString() === key);
    if (open !== undefined) {
      this.bindIfTracked(open);
    }
  }

  untrack(uri: vscode.Uri): void {
    const key = uri.toString();
    this.tracked.delete(key);
    this.unguarded.delete(key);
    this.unbind(key);
  }

  setGuard(guard: EditGuard | null): void {
    this.guard = guard;
  }

  bindingFor(uri: vscode.Uri): DocumentBinding | undefined {
    return this.active.get(uri.toString())?.binding;
  }

  boundText(uri: vscode.Uri): BoundText | undefined {
    return this.active.get(uri.toString());
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    for (const key of [...this.active.keys()]) {
      this.unbind(key);
    }
    this.tracked.clear();
    this.onDidChange.clear();
  }

  private bindIfTracked(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const text = this.tracked.get(key);
    if (text === undefined || this.active.has(key)) {
      return;
    }
    const binding = new DocumentBinding(text, new VscodeBoundDocument(document), {
      isLocked: (edit) => !this.unguarded.has(key) && (this.guard?.(document.uri, edit) ?? false),
      onTrace: (event) => {
        this.log.debug(`Binding ${document.uri.path}: ${event}`);
      },
      onDrift: (reason) => {
        this.log.warn(`Lost sync with ${document.uri.path}: ${reason}`);
        this.unbind(key);
        void vscode.window.showWarningMessage(
          'CoEdit lost sync with this file. Close and reopen it to sync again.',
        );
      },
    });
    this.active.set(key, { text, binding, undo: new UserUndo(text) });
    this.onDidChange.emit(undefined);
  }

  private unbind(key: string): void {
    const bound = this.active.get(key);
    if (bound === undefined) {
      return;
    }
    bound.binding.dispose();
    bound.undo.dispose();
    this.active.delete(key);
    this.onDidChange.emit(undefined);
  }
}
