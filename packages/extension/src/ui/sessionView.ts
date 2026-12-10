import type { Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import { GuestSession } from '../session/guestSession.js';
import { HostSession } from '../session/hostSession.js';
import type { Session } from '../session/session.js';
import type { SessionManager } from '../session/sessionManager.js';
import { sessionRows, type SessionRow, type SessionSnapshot } from './sessionRows.js';

export const SESSION_REFRESH_MS = 30_000;

export function snapshotOf(session: Session, now: number): SessionSnapshot {
  const base = {
    label: session instanceof GuestSession ? session.hostName : session.label,
    link: session.status.state,
    people: session.presence.people().length,
    recording: session.recording,
    openSuggestions: session.suggestions.suggestions().size,
    now,
  };
  if (session instanceof HostSession) {
    const current = session.activeInvites.find(
      (invite) => invite.inviteId === session.currentInviteId,
    );
    return {
      ...base,
      label: session.label,
      role: 'host',
      invite: current === undefined ? null : { expiresAt: current.expiresAt },
      keepAlive: session.keepAlive,
      restriction: session.restriction,
      suggestEveryone: session.suggestions.everyone,
      ports: session.ports.shared(),
    };
  }
  if (session instanceof GuestSession) {
    const forwarded = new Map(
      session.ports.forwarded().map((entry) => [entry.port, entry.localPort]),
    );
    return {
      ...base,
      role: 'guest',
      label: `${session.hostName}'s session`,
      guestRole: session.suggestions.suggesting
        ? 'suggesting'
        : session.ownRole === 'editor'
          ? 'editor'
          : 'viewer',
      ports: session.ports.shared().map((port) => {
        const localPort = forwarded.get(port.port);
        return localPort === undefined ? port : { ...port, localPort };
      }),
    };
  }
  return { ...base, role: 'guest', ports: [] };
}

export class SessionView implements vscode.TreeDataProvider<SessionRow>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly unsubscribeSessions: Unsubscribe;
  private stopSession: Unsubscribe | null = null;
  private readonly timer: ReturnType<typeof setInterval>;
  private rows: SessionRow[] = [];

  constructor(private readonly sessions: SessionManager) {
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.bind(session);
    });
    this.timer = setInterval(() => {
      this.refresh();
    }, SESSION_REFRESH_MS);
    this.bind(sessions.current);
  }

  get current(): readonly SessionRow[] {
    return this.rows;
  }

  getTreeItem(row: SessionRow): vscode.TreeItem {
    const item = new vscode.TreeItem(
      row.label,
      row.children === undefined
        ? vscode.TreeItemCollapsibleState.None
        : vscode.TreeItemCollapsibleState.Expanded,
    );
    item.id = row.id;
    item.iconPath = new vscode.ThemeIcon(row.icon);
    if (row.description !== undefined) {
      item.description = row.description;
    }
    if (row.tooltip !== undefined) {
      item.tooltip = row.tooltip;
    }
    if (row.contextValue !== undefined) {
      item.contextValue = row.contextValue;
    }
    if (row.command !== undefined) {
      item.command = { command: row.command, title: row.label, arguments: [...(row.args ?? [])] };
    }
    return item;
  }

  getChildren(row?: SessionRow): SessionRow[] {
    return row === undefined ? this.rows : [...(row.children ?? [])];
  }

  dispose(): void {
    clearInterval(this.timer);
    this.stopSession?.();
    this.unsubscribeSessions();
    this.changed.dispose();
  }

  private bind(session: Session | null): void {
    this.stopSession?.();
    this.stopSession = null;
    if (session !== null) {
      const refresh = (): void => {
        this.refresh();
      };
      const stops: Unsubscribe[] = [
        session.presence.onChange.on(refresh),
        session.status.onChange.on(refresh),
        session.onDidChangeRecording.on(refresh),
        session.suggestions.onDidChange.on(refresh),
      ];
      if (session instanceof HostSession) {
        stops.push(
          session.onKeepAliveChanged.on(refresh),
          session.onRestrictionChanged.on(refresh),
          session.onDidChangeInvites.on(refresh),
          session.ports.onDidChange.on(refresh),
        );
      } else if (session instanceof GuestSession) {
        stops.push(session.ports.onDidChange.on(refresh));
      }
      this.stopSession = () => {
        for (const stop of stops) {
          stop();
        }
      };
    }
    this.refresh();
  }

  private refresh(): void {
    const session = this.sessions.current;
    const next = session === null ? [] : sessionRows(snapshotOf(session, Date.now()));
    if (JSON.stringify(next) !== JSON.stringify(this.rows)) {
      this.rows = next;
      this.changed.fire(undefined);
    }
  }
}
