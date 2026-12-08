import type { Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import type { HistoryPanels } from '../history/historyPanel.js';
import type { HistoryStore, StoredHistory } from '../history/historyStore.js';
import { HostSession } from '../session/hostSession.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from './commandIds.js';

export const RECORDING_TEXT = '$(record) Recording';

export function recordingTooltip(isHost: boolean): string {
  return isHost
    ? 'CoEdit is recording this session: every change, who made it and when. Click to stop recording.'
    : 'The host is recording this session: every change, who made it and when. Click to see the history.';
}

function sizeText(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${String(Math.max(1, Math.round(bytes / 1024)))} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function pickStored(
  store: HistoryStore,
  title: string,
  canPickMany: boolean,
): Promise<StoredHistory[]> {
  const stored = await store.list();
  if (stored.length === 0) {
    void vscode.window.showInformationMessage(
      'There is no recorded CoEdit history on this computer.',
    );
    return [];
  }
  const items = stored.map((entry) => ({
    label: entry.label,
    description: `${new Date(entry.startedAt).toLocaleString()} · ${sizeText(entry.bytes)}`,
    entry,
  }));
  if (canPickMany) {
    const picked = await vscode.window.showQuickPick(items, { title, canPickMany: true });
    return picked?.map((item) => item.entry) ?? [];
  }
  const picked = await vscode.window.showQuickPick(items, { title });
  return picked === undefined ? [] : [picked.entry];
}

export async function openHistory(
  sessions: SessionManager,
  store: HistoryStore,
  panels: HistoryPanels,
): Promise<void> {
  const session = sessions.current;
  if (session === null) {
    const [entry] = await pickStored(store, 'Open a recorded session', false);
    const text = entry === undefined ? null : await store.read(entry.roomId);
    if (entry !== undefined && text !== null) {
      panels.open(`History: ${entry.label}`, text);
    }
    return;
  }
  const text =
    session instanceof HostSession
      ? await session.loadHistory()
      : await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Asking the host for the session history…',
          },
          () => session.loadHistory(),
        );
  panels.open('Session History', text);
}

export function toggleRecording(sessions: SessionManager): void {
  const session = sessions.current;
  if (!(session instanceof HostSession)) {
    return;
  }
  session.setRecording(!session.recording);
  void vscode.window.showInformationMessage(
    session.recording
      ? 'Recording this session. Everyone in it can see that it is recorded.'
      : 'Stopped recording this session. What was recorded so far is kept until you delete it.',
  );
}

export async function deleteHistory(sessions: SessionManager, store: HistoryStore): Promise<void> {
  const session = sessions.current;
  const remove = 'Delete';
  if (session instanceof HostSession) {
    const choice = await vscode.window.showWarningMessage(
      "Delete this session's recorded history from this computer?",
      { modal: true, detail: 'Recording continues if it is on. This cannot be undone.' },
      remove,
    );
    if (choice === remove) {
      await session.deleteHistory();
      void vscode.window.showInformationMessage('Session history deleted.');
    }
    return;
  }
  const picked = await pickStored(store, 'Delete recorded sessions', true);
  if (picked.length === 0) {
    return;
  }
  const choice = await vscode.window.showWarningMessage(
    `Delete the history of ${picked.length === 1 ? (picked[0]?.label ?? 'this session') : `${String(picked.length)} sessions`}?`,
    { modal: true, detail: 'This cannot be undone.' },
    remove,
  );
  if (choice !== remove) {
    return;
  }
  for (const entry of picked) {
    await store.remove(entry.roomId);
  }
  void vscode.window.showInformationMessage('Session history deleted.');
}

export class RecordingStatus implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
  private readonly unsubscribeSessions: Unsubscribe;
  private unsubscribeSession: Unsubscribe | null = null;

  constructor(private readonly sessions: SessionManager) {
    this.item.name = 'CoEdit recording';
    this.item.text = RECORDING_TEXT;
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.unsubscribeSession?.();
      this.unsubscribeSession =
        session?.onDidChangeRecording.on(() => {
          this.refresh();
        }) ?? null;
      this.refresh();
    });
  }

  get visible(): boolean {
    return this.sessions.current?.recording === true;
  }

  dispose(): void {
    this.unsubscribeSession?.();
    this.unsubscribeSessions();
    this.item.dispose();
  }

  private refresh(): void {
    const session = this.sessions.current;
    if (session?.recording !== true) {
      this.item.hide();
      return;
    }
    const isHost = session instanceof HostSession;
    this.item.tooltip = recordingTooltip(isHost);
    this.item.command = isHost ? COMMAND_IDS.toggleRecording : COMMAND_IDS.openHistory;
    this.item.show();
  }
}
