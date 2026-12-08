import type { Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import type { FollowEnd } from '../presence/followMode.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from './commandIds.js';

export const FOLLOWING_CONTEXT = 'coedit.following';

export function followingText(name: string): string {
  return `$(eye) Following ${name}`;
}

export function summonedMessage(name: string): string {
  return `${name} brought everyone to where they are. You follow them until you type, click or scroll.`;
}

export function followEndMessage(name: string, end: FollowEnd | null): string | null {
  return end === 'left' ? `${name} left the session, so you stopped following them.` : null;
}

function userIdOf(item: unknown): string | null {
  if (typeof item === 'string') {
    return item;
  }
  if (typeof item === 'object' && item !== null && 'userId' in item) {
    const { userId } = item;
    return typeof userId === 'string' ? userId : null;
  }
  return null;
}

export function bringEveryoneHere(sessions: SessionManager): void {
  const session = sessions.current;
  if (session?.role !== 'host') {
    return;
  }
  session.presence.bringEveryoneHere();
  const others = session.presence.people().length - 1;
  void vscode.window.showInformationMessage(
    others === 0
      ? 'Nobody else is in the session yet.'
      : `Asked ${others === 1 ? 'the other participant' : `all ${String(others)} participants`} to follow you.`,
  );
}

export async function followParticipant(sessions: SessionManager, item: unknown): Promise<void> {
  const presence = sessions.current?.presence;
  if (presence === undefined) {
    return;
  }
  let target = userIdOf(item);
  if (target === null) {
    const picked = await vscode.window.showQuickPick(
      presence
        .people()
        .filter((person) => !person.isSelf)
        .map((person) => ({ label: person.name, userId: person.userId })),
      { title: 'Follow a participant', placeHolder: 'Choose who to follow' },
    );
    target = picked?.userId ?? null;
  }
  if (target !== null && !presence.follow.follow(target)) {
    void vscode.window.showInformationMessage('That person is not in the session any more.');
  }
}

export class FollowStatus implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  private unsubscribeFollow: Unsubscribe | null = null;
  private readonly unsubscribeSessions: Unsubscribe;
  private names = new Map<string, string>();

  constructor(sessions: SessionManager) {
    this.item.name = 'CoEdit follow';
    this.item.command = COMMAND_IDS.stopFollowing;
    this.item.tooltip = 'Click to stop following';
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.unsubscribeFollow?.();
      this.unsubscribeFollow = null;
      if (session !== null) {
        const { presence } = session;
        const stops = [
          presence.follow.onDidChange.on(({ following, end }) => {
            this.names = new Map(presence.people().map((person) => [person.userId, person.name]));
            this.show(following, end);
          }),
          presence.onSummoned.on((hostId) => {
            const name = this.names.get(hostId) ?? 'The host';
            void vscode.window.showInformationMessage(summonedMessage(name));
          }),
        ];
        this.unsubscribeFollow = () => {
          for (const stop of stops) {
            stop();
          }
        };
      }
      this.show(null, null);
    });
  }

  get text(): string | null {
    return this.shownText;
  }

  dispose(): void {
    this.unsubscribeFollow?.();
    this.unsubscribeSessions();
    this.item.dispose();
  }

  private shownText: string | null = null;
  private lastTarget: string | null = null;

  private show(following: string | null, end: FollowEnd | null): void {
    const previous = this.lastTarget;
    this.lastTarget = following;
    void vscode.commands.executeCommand('setContext', FOLLOWING_CONTEXT, following !== null);
    if (following === null) {
      this.shownText = null;
      this.item.hide();
      const message =
        previous === null ? null : followEndMessage(this.names.get(previous) ?? 'They', end);
      if (message !== null) {
        void vscode.window.showInformationMessage(message);
      }
      return;
    }
    this.shownText = followingText(this.names.get(following) ?? 'a participant');
    this.item.text = this.shownText;
    this.item.show();
  }
}
