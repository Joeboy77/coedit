import { RoomClientError } from '@coedit/core';
import { CLOSE_CODES } from '@coedit/protocol';
import * as vscode from 'vscode';
import type { KeptRoom } from '../host/keptRooms.js';
import { HostSession, KeptRoomGoneError } from '../session/hostSession.js';
import type { SessionManager } from '../session/sessionManager.js';

export const KEPT_CHOICES = {
  resume: 'Resume Hosting',
  end: 'End Room',
  leaveRunning: 'Leave It Running',
  endForEveryone: 'End for Everyone',
} as const;

const GONE_CODES: ReadonlySet<number> = new Set([
  CLOSE_CODES.roomNotFound,
  CLOSE_CODES.roomEnded,
  CLOSE_CODES.unauthorized,
]);

function isGone(error: unknown): boolean {
  if (error instanceof KeptRoomGoneError) {
    return true;
  }
  return (
    error instanceof RoomClientError && error.close !== null && GONE_CODES.has(error.close.code)
  );
}

function labelOf(kept: KeptRoom): string {
  const root = vscode.Uri.parse(kept.root);
  const name =
    root.path
      .split('/')
      .filter((part) => part.length > 0)
      .pop() ?? root.path;
  return kept.onlyPaths?.length === 1 ? (kept.onlyPaths[0] ?? name) : name;
}

function belongsHere(kept: KeptRoom): boolean {
  return (vscode.workspace.workspaceFolders ?? []).some((folder) => {
    const root = folder.uri.toString();
    return kept.root === root || kept.root.startsWith(`${root}/`);
  });
}

export async function resumeKeptRoom(
  sessions: SessionManager,
  kept: KeptRoom,
): Promise<HostSession | null> {
  try {
    const session = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'CoEdit: catching up on the kept room',
      },
      () => sessions.resumeHost(kept),
    );
    if (session !== null) {
      void vscode.window.showInformationMessage(
        `You are hosting ${labelOf(kept)} again. Your guests can keep working with you.`,
      );
    }
    return session;
  } catch (error) {
    if (isGone(error)) {
      await sessions.forgetKept(kept.roomId);
      void vscode.window.showWarningMessage(
        `The CoEdit room for ${labelOf(kept)} has ended on the server, so there is nothing to bring back.`,
      );
      return null;
    }
    throw error;
  }
}

export async function offerKeptRoom(sessions: SessionManager): Promise<void> {
  const kept = (await sessions.keptRooms()).find(belongsHere);
  if (kept === undefined || sessions.current !== null) {
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    `Your CoEdit room for ${labelOf(kept)} is still running. Resume hosting to bring your guests' changes back to disk.`,
    KEPT_CHOICES.resume,
    KEPT_CHOICES.end,
  );
  if (choice === KEPT_CHOICES.resume) {
    await resumeKeptRoom(sessions, kept);
  } else if (choice === KEPT_CHOICES.end) {
    await confirmEndKeptRoom(sessions, kept);
  }
}

async function confirmEndKeptRoom(sessions: SessionManager, kept: KeptRoom): Promise<void> {
  const confirm = await vscode.window.showWarningMessage(
    `End the CoEdit room for ${labelOf(kept)}? Guests are disconnected and changes they made since you left are deleted from the server without reaching your disk.`,
    { modal: true },
    KEPT_CHOICES.endForEveryone,
  );
  if (confirm === KEPT_CHOICES.endForEveryone) {
    await sessions.endKeptRoom(kept);
  }
}

export async function pickKeptRoom(sessions: SessionManager): Promise<void> {
  const rooms = await sessions.keptRooms();
  if (rooms.length === 0) {
    void vscode.window.showInformationMessage('You have no CoEdit rooms running without you.');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    rooms.map((kept) => ({
      label: labelOf(kept),
      description: kept.serverUrl,
      detail: `Left ${new Date(kept.savedAt).toLocaleString()}`,
      kept,
    })),
    { placeHolder: 'Choose a kept room to host again' },
  );
  if (picked !== undefined) {
    await resumeKeptRoom(sessions, picked.kept);
  }
}

export async function toggleKeepAlive(sessions: SessionManager): Promise<void> {
  const session = sessions.current;
  if (!(session instanceof HostSession)) {
    void vscode.window.showInformationMessage('Only the host can keep a CoEdit room alive.');
    return;
  }
  const next = !session.keepAlive;
  await session.setKeepAlive(next);
  void vscode.window.showInformationMessage(
    next
      ? 'This room stays open when you leave. Guests can keep editing and you review their changes when you come back.'
      : 'This room ends when you leave. The server deleted what it kept for it.',
  );
}

const SUMMARY_WAIT_MS = 2_000;

function pause(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function endHostSession(sessions: SessionManager): Promise<void> {
  const session = sessions.current;
  if (session instanceof HostSession) {
    await Promise.race([session.prepareSummary(), pause(SUMMARY_WAIT_MS)]);
  }
  if (!(session instanceof HostSession) || !session.keepAlive) {
    sessions.end();
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    'Leave this room running so guests can keep editing, or end it for everyone?',
    { modal: true },
    KEPT_CHOICES.leaveRunning,
    KEPT_CHOICES.endForEveryone,
  );
  if (choice === KEPT_CHOICES.leaveRunning) {
    sessions.end('stepped_away');
  } else if (choice === KEPT_CHOICES.endForEveryone) {
    sessions.end('ended_by_user');
  }
}
