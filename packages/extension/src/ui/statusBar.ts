import type { Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import type { LinkState } from '../session/connectionStatus.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from './commandIds.js';

const STATE_ICONS: Record<LinkState, string> = {
  connected: '$(live-share)',
  reconnecting: '$(sync~spin)',
  host_away: '$(debug-disconnect)',
};

const STATE_DESCRIPTIONS: Record<LinkState, string> = {
  connected: 'Connected',
  reconnecting: 'Reconnecting to the CoEdit relay',
  host_away: 'The host is away. Files are read-only until they come back',
};

export function statusText(count: number, state: LinkState = 'connected'): string {
  return `${STATE_ICONS[state]} CoEdit: ${String(count)}`;
}

export function statusTooltip(count: number, state: LinkState, rttMs: number | null): string {
  const people = `${String(count)} ${count === 1 ? 'person' : 'people'} in this CoEdit session`;
  const latency =
    state === 'connected' && rttMs !== null ? ` (${String(Math.round(rttMs))} ms)` : '';
  return `${people}\n${STATE_DESCRIPTIONS[state]}${latency}`;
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
      if (session === null) {
        this.unsubscribePresence = null;
      } else {
        const stops = [
          session.presence.onChange.on(() => {
            this.refresh();
          }),
          session.status.onChange.on(() => {
            this.refresh();
          }),
        ];
        this.unsubscribePresence = () => {
          for (const stop of stops) {
            stop();
          }
        };
      }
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
    const { state, rttMs } = session.status;
    this.item.text = statusText(count, state);
    this.item.tooltip = statusTooltip(count, state, rttMs);
    this.item.backgroundColor =
      state === 'connected' ? undefined : new vscode.ThemeColor('statusBarItem.warningBackground');
    this.item.show();
  }
}
