import type { Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import { cursorColorId } from '../presence/colorIds.js';
import { describePerson, type Person } from '../presence/person.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from './commandIds.js';

export class ParticipantsView implements vscode.TreeDataProvider<Person>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private unsubscribePresence: Unsubscribe | null = null;
  private readonly unsubscribeSessions: Unsubscribe;

  constructor(private readonly sessions: SessionManager) {
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.unsubscribePresence?.();
      this.unsubscribePresence =
        session?.presence.onChange.on(() => {
          this.changed.fire(undefined);
        }) ?? null;
      this.changed.fire(undefined);
    });
  }

  getTreeItem(person: Person): vscode.TreeItem {
    const item = new vscode.TreeItem(person.name);
    item.id = person.userId;
    item.description = describePerson(person);
    item.iconPath = new vscode.ThemeIcon(
      'circle-filled',
      new vscode.ThemeColor(cursorColorId(person.colorIndex)),
    );
    item.contextValue = person.isSelf ? 'coedit.self' : `coedit.participant.${person.role}`;
    const tooltip = new vscode.MarkdownString();
    if (person.github !== null) {
      tooltip.appendMarkdown(`![](${person.github.avatarUrl}|width=48,height=48)\n\n`);
      tooltip.appendText(`${person.name}, verified as GitHub user ${person.github.login}`);
    } else {
      tooltip.appendText(`${person.name}, not verified`);
    }
    item.tooltip = tooltip;
    if (!person.isSelf) {
      item.command = {
        command: COMMAND_IDS.jumpToParticipant,
        title: 'Jump to Participant',
        arguments: [person.userId],
      };
    }
    return item;
  }

  getChildren(element?: Person): Person[] {
    return element === undefined ? (this.sessions.current?.presence.people() ?? []) : [];
  }

  dispose(): void {
    this.unsubscribePresence?.();
    this.unsubscribeSessions();
    this.changed.dispose();
  }
}
