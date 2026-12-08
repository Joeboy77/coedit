import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { EXTENSION_ID, VIEW_CONTAINER_ID, VIEW_IDS } from '../../src/constants.js';
import { COMMAND_IDS } from '../../src/ui/commandIds.js';
import { coeditApi } from './support.js';

const ACTIVATION_BUDGET_MS = 500;

describe('extension activation', () => {
  it('activates without errors', async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);

    assert.ok(extension, `extension ${EXTENSION_ID} is not installed`);
    await extension.activate();
    assert.equal(extension.isActive, true);
  });

  it('activates in under half a second', async () => {
    const api = await coeditApi();
    assert.ok(
      api.activationMs < ACTIVATION_BUDGET_MS,
      `activation took ${String(api.activationMs)} ms`,
    );
  });

  it('opens the CoEdit sidebar', async () => {
    await vscode.commands.executeCommand(`workbench.view.extension.${VIEW_CONTAINER_ID}`);
  });

  it('can focus every CoEdit view', async () => {
    for (const viewId of Object.values(VIEW_IDS)) {
      await vscode.commands.executeCommand(`${viewId}.focus`);
    }
  });

  it('registers every contributed command', async () => {
    await coeditApi();
    const registered = new Set(await vscode.commands.getCommands(true));
    const manifest = vscode.extensions.getExtension(EXTENSION_ID)?.packageJSON as {
      contributes: { commands: { command: string }[] };
    };
    const missing = manifest.contributes.commands
      .map((entry) => entry.command)
      .filter((command) => !registered.has(command));
    assert.deepEqual(missing, []);
    assert.ok(registered.has(COMMAND_IDS.getStarted));
  });

  it('opens the Getting Started walkthrough', async () => {
    await vscode.commands.executeCommand(COMMAND_IDS.getStarted);
  });
});
