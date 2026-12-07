import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

describe('VS Code edit semantics CoEdit relies on', () => {
  it('rejects a workspace edit computed against a document version that has moved on', async () => {
    const document = await vscode.workspace.openTextDocument({ content: 'abc' });
    const first = new vscode.WorkspaceEdit();
    first.insert(document.uri, new vscode.Position(0, 0), 'x');
    const second = new vscode.WorkspaceEdit();
    second.insert(document.uri, new vscode.Position(0, 3), 'y');

    const results = await Promise.all([
      vscode.workspace.applyEdit(first),
      vscode.workspace.applyEdit(second),
    ]);

    assert.deepEqual(results, [true, false]);
    assert.equal(document.getText(), 'xabc');
  });

  it('reports the edit in the document before applyEdit resolves', async () => {
    const document = await vscode.workspace.openTextDocument({ content: 'abc' });
    const before = document.version;
    const edit = new vscode.WorkspaceEdit();
    edit.insert(document.uri, new vscode.Position(0, 1), '!');

    assert.equal(await vscode.workspace.applyEdit(edit), true);
    assert.equal(document.version, before + 1);
    assert.equal(document.getText(), 'a!bc');
  });
});
