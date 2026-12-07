import * as vscode from 'vscode';
import { OUTPUT_CHANNEL_NAME } from './constants.js';
import { registerSidebar } from './ui/sidebar.js';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME, { log: true });
  context.subscriptions.push(output, ...registerSidebar());
  output.info('CoEdit activated');
}
