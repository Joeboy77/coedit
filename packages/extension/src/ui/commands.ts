import { initCrypto } from '@coedit/protocol';
import * as vscode from 'vscode';
import { relayUrl } from '../net/webSocketConnector.js';
import { HostSession } from '../session/hostSession.js';
import { parseJoinCode } from '../session/joinCode.js';
import type { SessionManager } from '../session/sessionManager.js';
import { VIEW_IDS } from '../constants.js';
import { COMMAND_IDS } from './commandIds.js';

function configuredRelayUrl(): string {
  const serverUrl = vscode.workspace.getConfiguration('coedit').get<string>('serverUrl', '');
  const url = relayUrl(serverUrl);
  if (url === null) {
    throw new Error(`The CoEdit server address "${serverUrl}" is not a valid http or https URL.`);
  }
  return url;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function copyInvite(joinCode: string): Promise<void> {
  await vscode.env.clipboard.writeText(joinCode);
}

async function documentToShare(resource: unknown): Promise<vscode.TextDocument | null> {
  if (resource instanceof vscode.Uri) {
    const stat = await vscode.workspace.fs.stat(resource);
    if (stat.type === vscode.FileType.Directory) {
      void vscode.window.showInformationMessage('CoEdit can share one file at a time for now.');
      return null;
    }
    return vscode.workspace.openTextDocument(resource);
  }
  const active = vscode.window.activeTextEditor?.document;
  if (active === undefined) {
    void vscode.window.showInformationMessage('Open the file you want to share first.');
    return null;
  }
  return active;
}

async function share(sessions: SessionManager, resource: unknown): Promise<void> {
  const document = await documentToShare(resource);
  if (document === null) {
    return;
  }
  const session = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Starting CoEdit session…' },
    () => sessions.host(document, configuredRelayUrl()),
  );
  await copyInvite(session.joinCode);
  const again = 'Copy Again';
  const choice = await vscode.window.showInformationMessage(
    'Invite code copied. Send it to a teammate, who runs "CoEdit: Join Session from Link…".',
    again,
  );
  if (choice === again) {
    await copyInvite(session.joinCode);
  }
}

async function join(sessions: SessionManager): Promise<void> {
  await initCrypto();
  const input = await vscode.window.showInputBox({
    title: 'Join a CoEdit session',
    prompt: 'Paste the invite code you were sent.',
    ignoreFocusOut: true,
    validateInput: (value) =>
      value.trim() === '' || parseJoinCode(value) !== null
        ? null
        : 'This is not a valid CoEdit invite code.',
  });
  const code = input === undefined ? null : parseJoinCode(input);
  if (code === null) {
    return;
  }
  const session = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Joining CoEdit session…' },
    () => sessions.join(code, configuredRelayUrl()),
  );
  await vscode.window.showTextDocument(session.document);
}

async function jumpToParticipant(sessions: SessionManager, userId: unknown): Promise<void> {
  const presence = sessions.current?.presence;
  if (presence === undefined) {
    return;
  }
  const others = presence.people().filter((person) => !person.isSelf);
  let target = typeof userId === 'string' ? userId : null;
  if (target === null) {
    const picked = await vscode.window.showQuickPick(
      others.map((person) => ({ label: person.name, userId: person.userId })),
      { title: 'Jump to a participant', placeHolder: 'Choose who to jump to' },
    );
    target = picked?.userId ?? null;
  }
  if (target !== null && !(await presence.jumpTo(target))) {
    void vscode.window.showInformationMessage(
      'That participant is not in the shared file right now.',
    );
  }
}

function guarded(
  action: (...args: unknown[]) => Promise<void>,
): (...args: unknown[]) => Promise<void> {
  return async (...args) => {
    try {
      await action(...args);
    } catch (error) {
      void vscode.window.showErrorMessage(messageOf(error));
    }
  };
}

export function registerCommands(sessions: SessionManager): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand(
      COMMAND_IDS.shareResource,
      guarded((resource) => share(sessions, resource)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.join,
      guarded(() => join(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.copyInviteLink,
      guarded(async () => {
        const session = sessions.current;
        if (session instanceof HostSession) {
          await copyInvite(session.joinCode);
          void vscode.window.showInformationMessage('Invite code copied.');
        }
      }),
    ),
    vscode.commands.registerCommand(COMMAND_IDS.endSession, () => {
      sessions.end();
    }),
    vscode.commands.registerCommand(COMMAND_IDS.leaveSession, () => {
      sessions.end();
    }),
    vscode.commands.registerCommand(
      COMMAND_IDS.jumpToParticipant,
      guarded((userId) => jumpToParticipant(sessions, userId)),
    ),
    vscode.commands.registerCommand(COMMAND_IDS.showParticipants, async () => {
      await vscode.commands.executeCommand(`${VIEW_IDS.participants}.focus`);
    }),
  ];
}
