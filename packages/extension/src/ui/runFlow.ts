import { canEdit } from '@coedit/protocol';
import * as vscode from 'vscode';
import type { Person } from '../presence/person.js';
import type { RunService } from '../run/runService.js';
import { commandDetail, GRANT_CHOICE, grantWarning } from '../run/runText.js';
import { HostSession } from '../session/hostSession.js';
import type { SessionManager } from '../session/sessionManager.js';

interface CommandPick extends vscode.QuickPickItem {
  readonly commandId: string;
}

interface PersonPick extends vscode.QuickPickItem {
  readonly person: Person;
}

function isPerson(value: unknown): value is Person {
  return typeof value === 'object' && value !== null && 'userId' in value && 'name' in value;
}

function usableRuns(sessions: SessionManager): RunService | null {
  const runs = sessions.current?.runs ?? null;
  if (runs === null) {
    void vscode.window.showInformationMessage(
      'Start or join a CoEdit session to run shared commands.',
    );
    return null;
  }
  if (!runs.isAvailable()) {
    void vscode.window.showWarningMessage(
      'Shared commands run on the host’s computer, so they are unavailable while the host is away.',
    );
    return null;
  }
  if (!runs.canRun()) {
    void vscode.window.showInformationMessage(
      'You do not have permission to run commands in this session. Ask the host to allow it.',
    );
    return null;
  }
  return runs;
}

function nameOf(sessions: SessionManager, userId: string | null): string | null {
  if (userId === null) {
    return null;
  }
  return (
    sessions.current?.presence.people().find((person) => person.userId === userId)?.name ?? null
  );
}

async function pickCommand(
  sessions: SessionManager,
  runs: RunService,
  onlyRunning: boolean,
): Promise<string | null> {
  const items: CommandPick[] = [...runs.commands()]
    .filter(([, command]) => !onlyRunning || command.state === 'running')
    .map(([commandId, command]) => ({
      commandId,
      label: command.label,
      description: command.command,
      detail: commandDetail(command, nameOf(sessions, command.startedBy)),
    }));
  if (items.length === 0) {
    void vscode.window.showInformationMessage(
      onlyRunning
        ? 'No shared command is running.'
        : 'The host has no commands to run. Add scripts to package.json, tasks or the coedit.runCommands setting.',
    );
    return null;
  }
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: onlyRunning ? 'Stop a shared command' : 'Run a command on the host’s computer',
    matchOnDescription: true,
  });
  return picked?.commandId ?? null;
}

export async function runSharedCommand(sessions: SessionManager): Promise<void> {
  const runs = usableRuns(sessions);
  const commandId = runs === null ? null : await pickCommand(sessions, runs, false);
  if (runs !== null && commandId !== null) {
    runs.start(commandId);
  }
}

export async function stopSharedCommand(sessions: SessionManager): Promise<void> {
  const runs = usableRuns(sessions);
  const commandId = runs === null ? null : await pickCommand(sessions, runs, true);
  if (runs !== null && commandId !== null) {
    runs.stop(commandId);
  }
}

async function pickGuest(session: HostSession, granted: boolean): Promise<Person | null> {
  const items: PersonPick[] = session.presence
    .people()
    .filter((person) => !person.isSelf && session.runner.mayRun(person.userId) === granted)
    .map((person) => ({ person, label: person.name, description: person.role }));
  if (items.length === 0) {
    void vscode.window.showInformationMessage(
      granted ? 'Nobody can run commands right now.' : 'Everyone here can already run commands.',
    );
    return null;
  }
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: granted ? 'Stop someone running commands' : 'Allow someone to run commands',
  });
  return picked?.person ?? null;
}

async function targetOf(
  sessions: SessionManager,
  item: unknown,
  granted: boolean,
): Promise<[HostSession, Person] | null> {
  const session = sessions.current;
  if (!(session instanceof HostSession)) {
    return null;
  }
  const person = isPerson(item) && !item.isSelf ? item : await pickGuest(session, granted);
  return person === null ? null : [session, person];
}

export async function allowRun(sessions: SessionManager, item: unknown): Promise<void> {
  const target = await targetOf(sessions, item, false);
  if (target === null) {
    return;
  }
  const [session, person] = target;
  const choice = await vscode.window.showWarningMessage(
    grantWarning(person.name, canEdit(session.roleOf(person.userId) ?? 'viewer')),
    { modal: true },
    GRANT_CHOICE,
  );
  if (choice === GRANT_CHOICE) {
    session.runner.grant(person.userId);
  }
}

export async function disallowRun(sessions: SessionManager, item: unknown): Promise<void> {
  const target = await targetOf(sessions, item, true);
  target?.[0].runner.revoke(target[1].userId);
}
