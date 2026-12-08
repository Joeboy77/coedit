import type { Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import type { SessionManager } from '../session/sessionManager.js';
import { badgeFor } from './badgeText.js';
import { cursorColorId } from './colorIds.js';

interface OpenBy {
  readonly names: string[];
  readonly colorIndex: number;
}

export class FileBadges implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.Uri[]>();
  readonly onDidChangeFileDecorations = this.changed.event;
  private readonly registration: vscode.Disposable;
  private readonly unsubscribeSessions: Unsubscribe;
  private unsubscribePresence: Unsubscribe | null = null;
  private open = new Map<string, OpenBy>();

  constructor(private readonly sessions: SessionManager) {
    this.registration = vscode.window.registerFileDecorationProvider(this);
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.unsubscribePresence?.();
      this.unsubscribePresence =
        session?.presence.onChange.on(() => {
          this.refresh();
        }) ?? null;
      this.refresh();
    });
  }

  badgeAt(uri: vscode.Uri): string | null {
    const openBy = this.open.get(uri.toString());
    return openBy === undefined ? null : (badgeFor(openBy.names)?.badge ?? null);
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const openBy = this.open.get(uri.toString());
    const text = openBy === undefined ? null : badgeFor(openBy.names);
    if (openBy === undefined || text === null) {
      return undefined;
    }
    const decoration = new vscode.FileDecoration(
      text.badge,
      text.tooltip,
      new vscode.ThemeColor(cursorColorId(openBy.colorIndex)),
    );
    decoration.propagate = false;
    return decoration;
  }

  dispose(): void {
    this.unsubscribePresence?.();
    this.unsubscribeSessions();
    this.registration.dispose();
    this.changed.dispose();
  }

  private refresh(): void {
    const presence = this.sessions.current?.presence;
    const next = new Map<string, OpenBy>();
    for (const { uri, name, colorIndex } of presence?.openFiles() ?? []) {
      const key = uri.toString();
      const known = next.get(key);
      if (known === undefined) {
        next.set(key, { names: [name], colorIndex });
      } else {
        known.names.push(name);
      }
    }
    const touched = new Set([...this.open.keys(), ...next.keys()]);
    const before = this.open;
    this.open = next;
    const changed = [...touched]
      .filter((key) => JSON.stringify(before.get(key)) !== JSON.stringify(next.get(key)))
      .map((key) => vscode.Uri.parse(key));
    if (changed.length > 0) {
      this.changed.fire(changed);
    }
  }
}
