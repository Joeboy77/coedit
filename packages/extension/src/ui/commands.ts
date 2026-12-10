import { initCrypto, type GuestRole } from '@coedit/protocol';
import * as vscode from 'vscode';
import { VIEW_IDS, WALKTHROUGH_ID } from '../constants.js';
import type { GitCredit } from '../git/gitCredit.js';
import type { GitHubLink } from '../identity/githubLink.js';
import type { ProfileStore } from '../identity/profile.js';
import type { ProblemReporter } from '../log/problemReporter.js';
import type { RedactingLog } from '../log/redactingLog.js';
import { HostFiles } from '../host/hostFiles.js';
import { describeScope, summariseScope } from '../host/scopeSummary.js';
import {
  fileShareRequest,
  folderShareRequest,
  labelOf,
  pickedShareRequest,
} from '../host/shareRequests.js';
import type { Person } from '../presence/person.js';
import { GuestSession } from '../session/guestSession.js';
import { HostSession, type ShareRequest } from '../session/hostSession.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from './commandIds.js';
import { bringEveryoneHere, followParticipant } from './followFlow.js';
import { closeSharedPort, openSharedPort, sharePort, stopSharingPort } from './portFlow.js';
import { addResourcesToScope, removeResourcesFromScope, urisOf } from './scopeFlow.js';
import {
  copyInviteLink,
  newInviteLink,
  revokeInviteLinks,
  showInviteQrCode,
} from './inviteFlow.js';
import { configuredServerUrl, joinWithInvite, promptForInvite } from './joinFlow.js';
import { endHostSession, pickKeptRoom, toggleKeepAlive } from './keptRoomFlow.js';
import { restrictJoining } from './restrictFlow.js';
import { allowRun, disallowRun, runSharedCommand, stopSharedCommand } from './runFlow.js';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function pickWorkspaceFolder(): Promise<vscode.Uri | null> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length <= 1) {
    return folders[0]?.uri ?? null;
  }
  const picked = await vscode.window.showWorkspaceFolderPick({
    placeHolder: 'Choose the folder to share',
  });
  return picked?.uri ?? null;
}

async function requestFor(uri: vscode.Uri): Promise<ShareRequest | null> {
  if (uri.scheme !== 'file') {
    void vscode.window.showInformationMessage(
      'Save the file to disk first. CoEdit shares files from your computer.',
    );
    return null;
  }
  const stat = await vscode.workspace.fs.stat(uri);
  if ((stat.type & vscode.FileType.Directory) !== 0) {
    return folderShareRequest(uri);
  }
  const request = fileShareRequest(uri);
  if (request === null) {
    void vscode.window.showErrorMessage('This file cannot be shared because of its name.');
  }
  return request;
}

async function shareRequestFor(
  resource: unknown,
  resources?: unknown,
): Promise<ShareRequest | null> {
  const picked = urisOf(resource, resources);
  if (picked.length > 1) {
    const request = pickedShareRequest(picked);
    if (request === null) {
      void vscode.window.showErrorMessage(
        'Pick files and folders from one workspace folder to share them together.',
      );
    }
    return request;
  }
  if (resource instanceof vscode.Uri) {
    return requestFor(resource);
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active !== undefined) {
    return requestFor(active);
  }
  const folder = await pickWorkspaceFolder();
  if (folder === null) {
    void vscode.window.showInformationMessage('Open a file or folder to share first.');
    return null;
  }
  return requestFor(folder);
}

async function confirmShare(request: ShareRequest): Promise<boolean> {
  const scan = await HostFiles.scan(request.scope);
  const picked = [...(request.scope.onlyPaths ?? [])];
  if (picked.length > 0 && picked.every((path) => scan.entries.get(path)?.protected === true)) {
    void vscode.window.showErrorMessage(
      `${picked.join(', ')} ${picked.length === 1 ? 'matches' : 'match'} your protection rules, so CoEdit will not share ${picked.length === 1 ? 'it' : 'them'}.`,
    );
    return false;
  }
  const hidesGitignored = vscode.workspace
    .getConfiguration('coedit')
    .get<boolean>('protectGitignored', true);
  const text = describeScope(
    labelOf(request),
    summariseScope(scan.entries, scan.withheld, scan.truncated),
    hidesGitignored,
  );
  const start = 'Start Session';
  const choice = await vscode.window.showInformationMessage(
    text.message,
    { modal: true, detail: text.detail },
    start,
  );
  return choice === start;
}

async function share(
  sessions: SessionManager,
  resource: unknown,
  resources?: unknown,
): Promise<void> {
  const request = await shareRequestFor(resource, resources);
  if (request === null || !(await confirmShare(request))) {
    return;
  }
  await startSharing(sessions, request);
}

async function shareFolder(sessions: SessionManager): Promise<void> {
  const folder = await pickWorkspaceFolder();
  if (folder === null) {
    void vscode.window.showInformationMessage('Open a folder to share first.');
    return;
  }
  await share(sessions, folder);
}

async function openSharedFile(sessions: SessionManager): Promise<void> {
  const session = sessions.current;
  if (!(session instanceof GuestSession)) {
    return;
  }
  const picks = session.files
    .entries()
    .filter(({ entry }) => entry.kind !== 'dir' && !entry.protected)
    .map(({ entry }) => ({ label: entry.path, path: entry.path }))
    .sort((left, right) => left.label.localeCompare(right.label));
  const picked = await vscode.window.showQuickPick(picks, {
    title: 'Open a shared file',
    placeHolder: 'Type to search the shared files',
    matchOnDescription: true,
  });
  if (picked !== undefined) {
    await vscode.commands.executeCommand(
      'vscode.open',
      vscode.Uri.joinPath(session.rootUri, ...picked.path.split('/')),
    );
  }
}

async function startSharing(sessions: SessionManager, request: ShareRequest): Promise<void> {
  const session = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Starting CoEdit session…' },
    () => sessions.host(request, configuredServerUrl()),
  );
  if (!(await copyInviteLink(session))) {
    return;
  }
  const again = 'Copy Again';
  const choice = await vscode.window.showInformationMessage(
    'Invite link copied. Anyone you send it to asks you before they can join.',
    again,
  );
  if (choice === again) {
    await copyInviteLink(session);
  }
}

async function join(sessions: SessionManager, log: RedactingLog): Promise<void> {
  await initCrypto();
  const invite = await promptForInvite();
  if (invite !== null) {
    await joinWithInvite(sessions, invite, log);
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
      'That participant is not in a shared file right now.',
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
  if (target === null) {
    return;
  }
  const [session, person] = target;
  if (session.suggestions.isSuggesting(person.userId)) {
    session.suggestions.setSuggesting(person.userId, false);
  }
  session.setRole(person.userId, role);
}

function setSuggesting(sessions: SessionManager, item: unknown, on: boolean): void {
  const target = hostAndTarget(sessions, item);
  target?.[0].suggestions.setSuggesting(target[1].userId, on);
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

type Guard = (
  action: (...args: unknown[]) => Promise<void>,
) => (...args: unknown[]) => Promise<void>;

function guardWith(log: RedactingLog, problems: ProblemReporter): Guard {
  return (action) =>
    async (...args) => {
      try {
        await action(...args);
      } catch (error) {
        const message = log.clean(messageOf(error));
        log.warn(message);
        void problems.showError(message);
      }
    };
}

export function registerCommands(
  sessions: SessionManager,
  profiles: ProfileStore,
  github: GitHubLink,
  log: RedactingLog,
  credit: GitCredit,
  problems: ProblemReporter,
): vscode.Disposable[] {
  const guarded = guardWith(log, problems);
  return [
    vscode.commands.registerCommand(
      COMMAND_IDS.shareResource,
      guarded((resource, resources) => share(sessions, resource, resources)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.shareFiles,
      guarded(async () => {
        const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
        const picked = await vscode.window.showOpenDialog({
          title: 'Share files and folders with CoEdit',
          ...(folder === undefined ? {} : { defaultUri: folder }),
          canSelectFiles: true,
          canSelectFolders: true,
          canSelectMany: true,
          openLabel: 'Share',
        });
        if (picked !== undefined && picked.length > 0) {
          await share(sessions, picked[0], picked);
        }
      }),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.shareFolder,
      guarded(() => shareFolder(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.openSharedFile,
      guarded(() => openSharedFile(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.join,
      guarded(() => join(sessions, log)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.reportProblem,
      guarded(() => problems.report(null)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.getStarted,
      guarded(async () => {
        await vscode.commands.executeCommand(
          'workbench.action.openWalkthrough',
          WALKTHROUGH_ID,
          false,
        );
      }),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.copyInviteLink,
      guarded(async () => {
        const session = sessions.current;
        if (session instanceof HostSession && (await copyInviteLink(session))) {
          void vscode.window.showInformationMessage('Invite link copied.');
        }
      }),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.showInviteQrCode,
      guarded(async () => {
        const session = sessions.current;
        if (session instanceof HostSession) {
          await showInviteQrCode(session);
        }
      }),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.newInviteLink,
      guarded(async () => {
        const session = sessions.current;
        if (session instanceof HostSession) {
          await newInviteLink(session);
        }
      }),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.revokeInviteLink,
      guarded(async () => {
        const session = sessions.current;
        if (session instanceof HostSession) {
          await revokeInviteLinks(session);
        }
      }),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.endSession,
      guarded(() => endHostSession(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.toggleKeepAlive,
      guarded(() => toggleKeepAlive(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.restrictJoining,
      guarded(() => restrictJoining(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.resumeKeptRoom,
      guarded(() => pickKeptRoom(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.commitWithCoAuthors,
      guarded(() => credit.commitWithCoAuthors()),
    ),
    vscode.commands.registerCommand(COMMAND_IDS.leaveSession, () => {
      sessions.end();
    }),
    vscode.commands.registerCommand(
      COMMAND_IDS.jumpToParticipant,
      guarded((userId) => jumpToParticipant(sessions, userId)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.addToScope,
      guarded((resource, resources) => addResourcesToScope(sessions, resource, resources)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.removeFromScope,
      guarded((resource, resources) => removeResourcesFromScope(sessions, resource, resources)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.sharePort,
      guarded(() => sharePort(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.stopSharingPort,
      guarded(() => stopSharingPort(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.openSharedPort,
      guarded((port) => openSharedPort(sessions, typeof port === 'number' ? port : undefined)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.closeSharedPort,
      guarded(() => closeSharedPort(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.follow,
      guarded((item) => followParticipant(sessions, item)),
    ),
    vscode.commands.registerCommand(COMMAND_IDS.bringEveryoneHere, () => {
      bringEveryoneHere(sessions);
    }),
    vscode.commands.registerCommand(COMMAND_IDS.stopFollowing, () => {
      sessions.current?.presence.follow.stop();
    }),
    vscode.commands.registerCommand(COMMAND_IDS.showParticipants, async () => {
      await vscode.commands.executeCommand(`${VIEW_IDS.participants}.focus`);
    }),
    vscode.commands.registerCommand(COMMAND_IDS.makeEditor, (item: unknown) => {
      setRole(sessions, item, 'editor');
    }),
    vscode.commands.registerCommand(COMMAND_IDS.makeViewer, (item: unknown) => {
      setRole(sessions, item, 'viewer');
    }),
    vscode.commands.registerCommand(COMMAND_IDS.switchToSuggesting, (item: unknown) => {
      setSuggesting(sessions, item, true);
    }),
    vscode.commands.registerCommand(COMMAND_IDS.letEditDirectly, (item: unknown) => {
      setSuggesting(sessions, item, false);
    }),
    vscode.commands.registerCommand(
      COMMAND_IDS.removeParticipant,
      guarded((item) => removeParticipant(sessions, item)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.run,
      guarded(() => runSharedCommand(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.stopRun,
      guarded(() => stopSharedCommand(sessions)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.allowRun,
      guarded((item) => allowRun(sessions, item)),
    ),
    vscode.commands.registerCommand(
      COMMAND_IDS.disallowRun,
      guarded((item) => disallowRun(sessions, item)),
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
