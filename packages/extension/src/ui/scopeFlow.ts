import * as vscode from 'vscode';
import { addToScope, removeFromScope } from '../host/scopePaths.js';
import { relativeSharedPath } from '../host/shareRequests.js';
import { HostSession } from '../session/hostSession.js';
import type { SessionManager } from '../session/sessionManager.js';

export function urisOf(resource: unknown, resources: unknown): vscode.Uri[] {
  if (Array.isArray(resources)) {
    const uris = resources.filter((item): item is vscode.Uri => item instanceof vscode.Uri);
    if (uris.length > 0) {
      return uris;
    }
  }
  return resource instanceof vscode.Uri ? [resource] : [];
}

function hostOf(sessions: SessionManager): HostSession | null {
  const session = sessions.current;
  return session instanceof HostSession ? session : null;
}

function pathsIn(session: HostSession, uris: readonly vscode.Uri[]): string[] | null {
  const paths: string[] = [];
  for (const uri of uris) {
    const path = relativeSharedPath(session.scope.root, uri);
    if (path === null) {
      void vscode.window.showErrorMessage(
        `${vscode.workspace.asRelativePath(uri)} is outside the shared folder, so it cannot be added or removed.`,
      );
      return null;
    }
    paths.push(path);
  }
  return paths;
}

export async function addResourcesToScope(
  sessions: SessionManager,
  resource: unknown,
  resources: unknown,
): Promise<void> {
  const session = hostOf(sessions);
  if (session === null) {
    return;
  }
  let uris = urisOf(resource, resources);
  if (uris.length === 0) {
    uris =
      (await vscode.window.showOpenDialog({
        title: 'Add to the CoEdit session',
        defaultUri: session.scope.root,
        canSelectFiles: true,
        canSelectFolders: true,
        canSelectMany: true,
        openLabel: 'Share',
      })) ?? [];
  }
  const paths = pathsIn(session, uris);
  if (paths === null || paths.length === 0) {
    return;
  }
  await session.changeScope((scope) => paths.reduce(addToScope, scope));
  void vscode.window.showInformationMessage(
    `Shared ${paths.length === 1 ? (paths[0] ?? '') : `${String(paths.length)} items`} with the session.`,
  );
}

export async function removeResourcesFromScope(
  sessions: SessionManager,
  resource: unknown,
  resources: unknown,
): Promise<void> {
  const session = hostOf(sessions);
  if (session === null) {
    return;
  }
  let paths = pathsIn(session, urisOf(resource, resources));
  if (paths === null) {
    return;
  }
  if (paths.length === 0) {
    const picked = await vscode.window.showQuickPick(
      session.files.sharedPaths().map((path) => ({ label: path, path })),
      {
        title: 'Stop sharing',
        placeHolder: 'Choose what guests should no longer see',
        canPickMany: true,
      },
    );
    paths = picked?.map((item) => item.path) ?? [];
  }
  if (paths.length === 0) {
    return;
  }
  const removing = paths;
  const changed = await session.changeScope((scope) =>
    removing.reduce<ReturnType<typeof removeFromScope>>(
      (current, path) => (current === null ? null : removeFromScope(current, path)),
      scope,
    ),
  );
  if (!changed) {
    void vscode.window.showWarningMessage(
      'That would leave nothing shared. End the session instead if you want to stop sharing everything.',
    );
    return;
  }
  void vscode.window.showInformationMessage(
    `Stopped sharing ${removing.length === 1 ? (removing[0] ?? '') : `${String(removing.length)} items`}. Guests no longer see it.`,
  );
}
