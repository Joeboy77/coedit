import * as vscode from 'vscode';
import type { BoundDocument } from './documentBinding.js';
import type { TextEdit } from './textEdits.js';

export class VscodeBoundDocument implements BoundDocument {
  constructor(private readonly document: vscode.TextDocument) {}

  get version(): number {
    return this.document.version;
  }

  getText(): string {
    return this.document.getText();
  }

  applyEdits(edits: readonly TextEdit[]): Promise<boolean> {
    const workspaceEdit = new vscode.WorkspaceEdit();
    for (const edit of edits) {
      const range = new vscode.Range(
        this.document.positionAt(edit.offset),
        this.document.positionAt(edit.offset + edit.deleteLength),
      );
      workspaceEdit.replace(this.document.uri, range, edit.insertText);
    }
    return Promise.resolve(vscode.workspace.applyEdit(workspaceEdit));
  }
}
