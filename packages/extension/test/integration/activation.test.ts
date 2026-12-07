import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { EXTENSION_ID, VIEW_CONTAINER_ID, VIEW_IDS } from '../../src/constants.js';

describe('extension activation', () => {
  it('activates without errors', async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);

    assert.ok(extension, `extension ${EXTENSION_ID} is not installed`);
    await extension.activate();
    assert.equal(extension.isActive, true);
  });

  it('opens the CoEdit sidebar', async () => {
    await vscode.commands.executeCommand(`workbench.view.extension.${VIEW_CONTAINER_ID}`);
  });

  it('can focus every CoEdit view', async () => {
    for (const viewId of Object.values(VIEW_IDS)) {
      await vscode.commands.executeCommand(`${viewId}.focus`);
    }
  });
});
