import type { Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from './commandIds.js';

export function statusText(count: number): string {
  return `$(live-share) CoEdit: ${String(count)}`;
}

export class SessionStatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  private unsubscribePresence: Unsubscribe | null = null;
  private readonly unsubscribeSessions: Unsubscribe;

  constructor(private readonly sessions: SessionManager) {
    this.item.name = 'CoEdit';
    this.item.command = COMMAND_IDS.showParticipants;
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.unsubscribePresence?.();
      this.unsubscribePresence =
        session?.presence.onChange.on(() => {
          this.refresh();
        }) ?? null;
      this.refresh();
    });
  }

  get text(): string | null {
    return this.sessions.current === null ? null : this.item.text;
  }

  dispose(): void {
    this.unsubscribePresence?.();
    this.unsubscribeSessions();
    this.item.dispose();
  }

  private refresh(): void {
    const session = this.sessions.current;
    if (session === null) {
      this.item.hide();
      return;
    }
    const count = session.presence.people().length;
    this.item.text = statusText(count);
    this.item.tooltip = `${String(count)} ${count === 1 ? 'person' : 'people'} in this CoEdit session`;
    this.item.show();
  }
}
