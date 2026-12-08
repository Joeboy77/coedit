import type { Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import { cursorColorId } from '../presence/colorIds.js';
import { contextValueOf, describePerson, type Person } from '../presence/person.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from './commandIds.js';

export interface InviteRow {
  readonly kind: 'invite';
}

export type ParticipantItem = Person | InviteRow;

export const INVITE_ROW: InviteRow = { kind: 'invite' };

function isInviteRow(item: ParticipantItem): item is InviteRow {
  return 'kind' in item;
}

export class ParticipantsView
  implements vscode.TreeDataProvider<ParticipantItem>, vscode.Disposable
{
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

  getTreeItem(element: ParticipantItem): vscode.TreeItem {
    if (isInviteRow(element)) {
      const invite = new vscode.TreeItem('Copy invite link');
      invite.id = 'coedit.invite';
      invite.iconPath = new vscode.ThemeIcon('link');
      invite.description = 'send it to people you want to invite';
      invite.tooltip = 'Copies the invite link. You approve everyone who uses it.';
      invite.contextValue = 'coedit.invite';
      invite.command = { command: COMMAND_IDS.copyInviteLink, title: 'Copy Invite Link' };
      return invite;
    }
    const person = element;
    const item = new vscode.TreeItem(person.name);
    item.id = person.userId;
    item.description = describePerson(person);
    item.iconPath = new vscode.ThemeIcon(
      'circle-filled',
      new vscode.ThemeColor(cursorColorId(person.colorIndex)),
    );
    item.contextValue = contextValueOf(person);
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

  getChildren(element?: ParticipantItem): ParticipantItem[] {
    const session = this.sessions.current;
    if (element !== undefined || session === null) {
      return [];
    }
    const people = session.presence.people();
    return session.role === 'host' ? [INVITE_ROW, ...people] : people;
  }

  dispose(): void {
    this.unsubscribePresence?.();
    this.unsubscribeSessions();
    this.changed.dispose();
  }
}
