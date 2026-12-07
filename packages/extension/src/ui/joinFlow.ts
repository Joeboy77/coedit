import * as vscode from 'vscode';
import { hasRoomFolder } from '../guest/workspaceFolder.js';
import type { GuestSession } from '../session/guestSession.js';
import { COMMAND_IDS } from './commandIds.js';
import { parseInviteLink, parseJoinUri, type Invite } from '../session/inviteLink.js';
import type { SessionManager } from '../session/sessionManager.js';

export function configuredServerUrl(): string {
  return vscode.workspace.getConfiguration('coedit').get<string>('serverUrl', '');
}

export function sameServer(first: string, second: string): boolean {
  try {
    return new URL(first).origin === new URL(second).origin;
  } catch {
    return false;
  }
}

async function confirmServer(invite: Invite): Promise<boolean> {
  if (sameServer(invite.serverUrl, configuredServerUrl())) {
    return true;
  }
  const connect = 'Connect';
  const choice = await vscode.window.showWarningMessage(
    `This invite uses the CoEdit server ${invite.serverUrl}, which is not your configured server. Only continue if you trust the person who sent it.`,
    { modal: true },
    connect,
  );
  return choice === connect;
}

export async function joinWithInvite(sessions: SessionManager, invite: Invite): Promise<void> {
  if (!(await confirmServer(invite))) {
    return;
  }
  const session = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'CoEdit',
      cancellable: false,
    },
    (progress) => {
      progress.report({ message: 'Connecting…' });
      return sessions.join(invite, {
        onWaitingForHost: () => {
          progress.report({ message: 'Waiting for the host to let you in…' });
        },
      });
    },
  );
  await revealSharedFiles(session);
  if (session.ownRole === 'viewer') {
    void vscode.window.showInformationMessage(
      'You joined as a viewer. Shared files are read-only.',
    );
  }
}

export async function revealSharedFiles(session: GuestSession): Promise<void> {
  const single = session.meta.scopeKind === 'file' || session.meta.scopeKind === 'files';
  const first = single ? session.firstSharedFile() : null;
  if (first !== null) {
    await vscode.window.showTextDocument(first);
    return;
  }
  if (hasRoomFolder(session.roomId)) {
    await vscode.commands.executeCommand('workbench.view.explorer');
    return;
  }
  await vscode.commands.executeCommand(COMMAND_IDS.openSharedFile);
}

export async function promptForInvite(): Promise<Invite | null> {
  const input = await vscode.window.showInputBox({
    title: 'Join a CoEdit session',
    prompt: 'Paste the invite link you were sent.',
    ignoreFocusOut: true,
    validateInput: (value) =>
      value.trim() === '' || parseInviteLink(value) !== null
        ? null
        : 'This is not a valid CoEdit invite link.',
  });
  return input === undefined ? null : parseInviteLink(input);
}

export function inviteFromUri(uri: vscode.Uri): Invite | null {
  return uri.path === '/join' ? parseJoinUri(uri.query, uri.fragment) : null;
}
