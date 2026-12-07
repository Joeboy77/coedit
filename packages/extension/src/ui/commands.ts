import { initCrypto, type GuestRole } from '@coedit/protocol';
import * as vscode from 'vscode';
import { VIEW_IDS } from '../constants.js';
import type { GitHubLink } from '../identity/githubLink.js';
import type { ProfileStore } from '../identity/profile.js';
import type { Person } from '../presence/person.js';
import { HostSession } from '../session/hostSession.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from './commandIds.js';
import { configuredServerUrl, joinWithInvite, promptForInvite } from './joinFlow.js';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function copyInvite(link: string): Promise<void> {
  await vscode.env.clipboard.writeText(link);
}

async function documentToShare(resource: unknown): Promise<vscode.TextDocument | null> {
  if (resource instanceof vscode.Uri) {
    const stat = await vscode.workspace.fs.stat(resource);
    if (stat.type === vscode.FileType.Directory) {
      void vscode.window.showInformationMessage('CoEdit can share one file at a time for now.');
      return null;
    }
    return vscode.workspace.openTextDocument(resource);
  }
  const active = vscode.window.activeTextEditor?.document;
  if (active === undefined) {
    void vscode.window.showInformationMessage('Open the file you want to share first.');
    return null;
  }
  return active;
}

async function share(sessions: SessionManager, resource: unknown): Promise<void> {
  const document = await documentToShare(resource);
  if (document === null) {
    return;
  }
  const session = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Starting CoEdit session…' },
    () => sessions.host(document, configuredServerUrl()),
  );
  await copyInvite(session.inviteLink);
  const again = 'Copy Again';
  const choice = await vscode.window.showInformationMessage(
    'Invite link copied. Anyone you send it to asks you before they can join.',
    again,
  );
  if (choice === again) {
    await copyInvite(session.inviteLink);
  }
}

async function join(sessions: SessionManager): Promise<void> {
  await initCrypto();
  const invite = await promptForInvite();
  if (invite !== null) {
    await joinWithInvite(sessions, invite);
  }
}

async function jumpToParticipant(sessions: SessionManager, userId: unknown): Promise<void> {
  const presence = sessions.current?.presence;
  if (presence === undefined) {
    return;
  }
  const others = presence.people().filter((person) => !person.isSelf);
  let target = typeof userId === 'string' ? userId : null;
  if (target === null) {
    const picked = await vscode.window.showQuickPick(
      others.map((person) => ({ label: person.name, userId: person.userId })),
      { title: 'Jump to a participant', placeHolder: 'Choose who to jump to' },
    );
    target = picked?.userId ?? null;
  }
  if (target !== null && !(await presence.jumpTo(target))) {
    void vscode.window.showInformationMessage(
      'That participant is not in the shared file right now.',
    );
  }
}

function isPerson(value: unknown): value is Person {
  return typeof value === 'object' && value !== null && 'userId' in value && 'name' in value;
}

function hostAndTarget(sessions: SessionManager, item: unknown): [HostSession, Person] | null {
  const session = sessions.current;
  if (!(session instanceof HostSession) || !isPerson(item) || item.isSelf) {
    return null;
  }
  return [session, item];
}

function setRole(sessions: SessionManager, item: unknown, role: GuestRole): void {
  const target = hostAndTarget(sessions, item);
  target?.[0].setRole(target[1].userId, role);
}

async function removeParticipant(sessions: SessionManager, item: unknown): Promise<void> {
  const target = hostAndTarget(sessions, item);
  if (target === null) {
    return;
  }
  const [session, person] = target;
  const remove = 'Remove';
  const choice = await vscode.window.showWarningMessage(
    `Remove ${person.name} from this session? They cannot rejoin with the same link.`,
    { modal: true },
    remove,
  );
  if (choice === remove) {
    session.remove(person.userId);
  }
}

function guarded(
  action: (...args: unknown[]) => Promise<void>,
): (...args: unknown[]) => Promise<void> {
  return async (...args) => {
    try {
      await action(...args);
    } catch (error) {
      void vscode.window.showErrorMessage(messageOf(error));
    }
  };
}

export function registerCommands(
  sessions: SessionManager,
  profiles: ProfileStore,
  github: GitHubLink,
): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand(
      COMMAND_IDS.shareResource,
      guarded((resource) => share(sessions, resource)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.join,
      guarded(() => join(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.copyInviteLink,
      guarded(async () => {
        const session = sessions.current;
        if (session instanceof HostSession) {
          await copyInvite(session.inviteLink);
          void vscode.window.showInformationMessage('Invite link copied.');
        }
      }),
    ),
    vscode.commands.registerCommand(COMMAND_IDS.endSession, () => {
      sessions.end();
    }),
    vscode.commands.registerCommand(COMMAND_IDS.leaveSession, () => {
      sessions.end();
    }),
    vscode.commands.registerCommand(
      COMMAND_IDS.jumpToParticipant,
      guarded((userId) => jumpToParticipant(sessions, userId)),
    ),
    vscode.commands.registerCommand(COMMAND_IDS.showParticipants, async () => {
      await vscode.commands.executeCommand(`${VIEW_IDS.participants}.focus`);
    }),
    vscode.commands.registerCommand(COMMAND_IDS.makeEditor, (item: unknown) => {
      setRole(sessions, item, 'editor');
    }),
    vscode.commands.registerCommand(COMMAND_IDS.makeViewer, (item: unknown) => {
      setRole(sessions, item, 'viewer');
    }),
    vscode.commands.registerCommand(
      COMMAND_IDS.removeParticipant,
      guarded((item) => removeParticipant(sessions, item)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.linkGitHub,
      guarded(async () => {
        const account = await github.link();
        void vscode.window.showInformationMessage(
          `CoEdit will show you as verified GitHub user ${account} in sessions you start or join from now on.`,
        );
      }),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.unlinkGitHub,
      guarded(async () => {
        await github.unlink();
        void vscode.window.showInformationMessage('CoEdit no longer uses your GitHub account.');
      }),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.editProfile,
      guarded(async () => {
        await profiles.edit();
      }),
    ),
  ];
}
