import { initCrypto } from '@coedit/protocol';
import * as vscode from 'vscode';
import { DocumentBindings } from './binding/documentBindings.js';
import { OUTPUT_CHANNEL_NAME } from './constants.js';
import { COEDIT_SCHEME, CoEditFileSystemProvider } from './fs/coeditFileSystemProvider.js';
import { loadDeviceKeys } from './identity/deviceKeys.js';
import { GitHubLink } from './identity/githubLink.js';
import { ProfileStore } from './identity/profile.js';
import { nodeFetch, RelaySessions } from './net/relaySessions.js';
import { connectWebSocket } from './net/webSocketConnector.js';
import { SessionManager } from './session/sessionManager.js';
import { NotificationApprovals } from './ui/approvals.js';
import { registerCommands } from './ui/commands.js';
import { inviteFromUri, joinWithInvite } from './ui/joinFlow.js';
import { registerSidebar } from './ui/sidebar.js';
import { SessionStatusBar } from './ui/statusBar.js';
import type { ApprovalPrompt } from './session/session.js';

export interface CoEditApi {
  readonly sessions: SessionManager;
  readonly statusBar: SessionStatusBar;
  readonly profiles: ProfileStore;
  setApprovals(prompt: ApprovalPrompt | null): void;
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
  const profiles = new ProfileStore(context.globalState);
  const github = new GitHubLink(context.globalState);
  const notifications = new NotificationApprovals();
  let approvals: ApprovalPrompt = notifications;
  const sessions = new SessionManager({
    clientVersion: clientVersionOf(context),
    connect: connectWebSocket,
    bindings,
    fileSystem,
    relays: new RelaySessions(() => loadDeviceKeys(context.secrets), nodeFetch),
    profile: () => profiles.ensure(),
    githubToken: () => github.token(),
    secrets: context.secrets,
    approvals: {
      ask: (request) => approvals.ask(request),
      cancel: (userId) => {
        approvals.cancel(userId);
      },
    },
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
    ...registerCommands(sessions, profiles, github),
    vscode.window.registerUriHandler({
      handleUri: async (uri) => {
        const invite = inviteFromUri(uri);
        if (invite === null) {
          void vscode.window.showErrorMessage('This CoEdit link is not valid.');
          return;
        }
        try {
          await joinWithInvite(sessions, invite);
        } catch (error) {
          void vscode.window.showErrorMessage(
            error instanceof Error ? error.message : String(error),
          );
        }
      },
    }),
  );
  log.info('CoEdit activated');
  return {
    sessions,
    statusBar,
    profiles,
    setApprovals: (prompt) => {
      approvals = prompt ?? notifications;
    },
  };
}
