import * as vscode from 'vscode';
import { hasRoomFolder } from '../guest/workspaceFolder.js';
import { JoinError, type GuestSession } from '../session/guestSession.js';
import type { JoinNextStep } from '../session/closeReasons.js';
import { CancelledError } from '../session/timeout.js';
import type { RedactingLog } from '../log/redactingLog.js';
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

export const JOIN_WAITING_MESSAGE = 'Waiting for the host to let you in. Cancel to stop asking.';

const RETRY = 'Try Again';
const NEW_LINK = 'Paste a New Link';

function nextStepOf(error: unknown): JoinNextStep {
  return error instanceof JoinError ? error.nextStep : 'retry';
}

function actionsFor(step: JoinNextStep): string[] {
  if (step === 'retry') {
    return [RETRY];
  }
  if (step === 'newLink') {
    return [NEW_LINK];
  }
  return [];
}

async function attemptJoin(sessions: SessionManager, invite: Invite): Promise<GuestSession | null> {
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'CoEdit',
      cancellable: true,
    },
    async (progress, token) => {
      const controller = new AbortController();
      const subscription = token.onCancellationRequested(() => {
        controller.abort();
      });
      progress.report({ message: 'Connecting…' });
      try {
        return await sessions.join(invite, {
          onWaitingForHost: () => {
            progress.report({ message: JOIN_WAITING_MESSAGE });
          },
          signal: controller.signal,
        });
      } catch (error) {
        if (error instanceof CancelledError) {
          return null;
        }
        throw error;
      } finally {
        subscription.dispose();
      }
    },
  );
}

export async function joinWithInvite(
  sessions: SessionManager,
  invite: Invite,
  log: RedactingLog,
): Promise<void> {
  if (!(await confirmServer(invite))) {
    return;
  }
  let session: GuestSession | null;
  try {
    session = await attemptJoin(sessions, invite);
  } catch (error) {
    const message = log.clean(error instanceof Error ? error.message : String(error));
    log.warn(message);
    const choice = await vscode.window.showErrorMessage(message, ...actionsFor(nextStepOf(error)));
    if (choice === RETRY) {
      await joinWithInvite(sessions, invite, log);
    } else if (choice === NEW_LINK) {
      await vscode.commands.executeCommand(COMMAND_IDS.join);
    }
    return;
  }
  if (session === null) {
    return;
  }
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
