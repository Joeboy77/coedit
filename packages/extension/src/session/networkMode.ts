import * as vscode from 'vscode';

export { LOW_DATA_BATCH_MS, LOW_DATA_PRESENCE_MS } from './connectionQuality.js';

export function lowDataMode(): boolean {
  return vscode.workspace.getConfiguration('coedit').get<boolean>('lowDataMode', false);
}
