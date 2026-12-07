import * as vscode from 'vscode';
import type * as Y from 'yjs';
import type { Logger } from '../log/redactingLog.js';
import { DocumentBinding } from './documentBinding.js';
import { VscodeBoundDocument } from './vscodeDocument.js';

export class DocumentBindings implements vscode.Disposable {
  private readonly tracked = new Map<string, Y.Text>();
  private readonly active = new Map<string, DocumentBinding>();
  private readonly subscriptions: vscode.Disposable[];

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
          ?.handleDocumentChange(event.contentChanges, event.document.version);
      }),
    ];
  }

  track(uri: vscode.Uri, text: Y.Text): void {
    const key = uri.toString();
    this.tracked.set(key, text);
    const open = vscode.workspace.textDocuments.find((document) => document.uri.toString() === key);
    if (open !== undefined) {
      this.bindIfTracked(open);
    }
  }

  untrack(uri: vscode.Uri): void {
    const key = uri.toString();
    this.tracked.delete(key);
    this.unbind(key);
  }

  bindingFor(uri: vscode.Uri): DocumentBinding | undefined {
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
  }

  private bindIfTracked(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const text = this.tracked.get(key);
    if (text === undefined || this.active.has(key)) {
      return;
    }
    const binding = new DocumentBinding(text, new VscodeBoundDocument(document), {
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
    this.active.set(key, binding);
  }

  private unbind(key: string): void {
    this.active.get(key)?.dispose();
    this.active.delete(key);
  }
}
