import { initCrypto, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import { DocumentBindings } from './binding/documentBindings.js';
import { resolveDisplayName } from './identity/displayName.js';
import { OUTPUT_CHANNEL_NAME } from './constants.js';
import { COEDIT_SCHEME, CoEditFileSystemProvider } from './fs/coeditFileSystemProvider.js';
import { connectWebSocket } from './net/webSocketConnector.js';
import { SessionManager } from './session/sessionManager.js';
import { registerCommands } from './ui/commands.js';
import { registerSidebar } from './ui/sidebar.js';
import { SessionStatusBar } from './ui/statusBar.js';

export interface CoEditApi {
  readonly sessions: SessionManager;
  readonly statusBar: SessionStatusBar;
}

function clientVersionOf(context: vscode.ExtensionContext): string {
  const manifest = context.extension.packageJSON as { version?: unknown };
  return typeof manifest.version === 'string' ? manifest.version : '0.0.0';
}

export async function activate(context: vscode.ExtensionContext): Promise<CoEditApi> {
  await initCrypto();
  const log = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME, { log: true });
  const fileSystem = new CoEditFileSystemProvider();
  const bindings = new DocumentBindings(log);
  const sessions = new SessionManager({
    userId: randomId(9),
    displayName: () =>
      resolveDisplayName(
        vscode.workspace.getConfiguration('coedit').get<string>('displayName', ''),
      ),
    clientVersion: clientVersionOf(context),
    connect: connectWebSocket,
    bindings,
    fileSystem,
    log,
  });
  const statusBar = new SessionStatusBar(sessions);
  context.subscriptions.push(
    log,
    vscode.workspace.registerFileSystemProvider(COEDIT_SCHEME, fileSystem, {
      isCaseSensitive: true,
    }),
    bindings,
    sessions,
    statusBar,
    ...registerSidebar(sessions),
    ...registerCommands(sessions),
  );
  log.info('CoEdit activated');
  return { sessions, statusBar };
}
