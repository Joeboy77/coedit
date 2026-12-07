import * as vscode from 'vscode';
import type { DocumentBindings } from '../binding/documentBindings.js';
import { diffEdits } from '../binding/textEdits.js';
import { COMMAND_IDS } from '../ui/commandIds.js';

export const SHARED_EDITOR_CONTEXT = 'coedit.sharedEditorFocused';

function perUserUndo(): boolean {
  return vscode.workspace.getConfiguration('coedit').get<boolean>('perUserUndo', true);
}

export class SharedUndo implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[];
  private readonly stopFollowing: () => void;
  private focused: boolean | null = null;

  constructor(private readonly bindings: DocumentBindings) {
    this.stopFollowing = bindings.onDidChange.on(() => {
      this.refresh();
    });
    this.subscriptions = [
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.refresh();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('coedit.perUserUndo')) {
          this.refresh();
        }
      }),
      vscode.commands.registerCommand(COMMAND_IDS.undo, () => this.step('undo')),
      vscode.commands.registerCommand(COMMAND_IDS.redo, () => this.step('redo')),
    ];
    this.refresh();
  }

  async step(direction: 'undo' | 'redo'): Promise<boolean> {
    const editor = vscode.window.activeTextEditor;
    const bound = editor === undefined ? undefined : this.bindings.boundText(editor.document.uri);
    if (editor === undefined || bound === undefined) {
      return false;
    }
    await bound.binding.whenIdle();
    const before = bound.text.toJSON();
    const changed = direction === 'undo' ? bound.undo.undo() : bound.undo.redo();
    if (!changed) {
      return false;
    }
    await bound.binding.whenIdle();
    const first = diffEdits(before, bound.text.toJSON())[0];
    if (first !== undefined && vscode.window.activeTextEditor === editor) {
      const position = editor.document.positionAt(first.offset + first.insertText.length);
      editor.selection = new vscode.Selection(position, position);
      editor.revealRange(new vscode.Range(position, position));
    }
    return true;
  }

  dispose(): void {
    this.stopFollowing();
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }

  private refresh(): void {
    const editor = vscode.window.activeTextEditor;
    const focused =
      perUserUndo() &&
      editor !== undefined &&
      this.bindings.boundText(editor.document.uri) !== undefined;
    if (focused !== this.focused) {
      this.focused = focused;
      void vscode.commands.executeCommand('setContext', SHARED_EDITOR_CONTEXT, focused);
    }
  }
}
