import * as vscode from 'vscode';
import { GIT_STATUS_UNTRACKED, type GitApi, type GitRepository } from '../git/gitApi.js';
import { IGNORE_PATH_CASE } from '../host/hostFiles.js';
import { isSamePath, pathBelow } from '../host/rootPaths.js';
import type { WorkingChange } from './collectChanges.js';

export interface RepositoryChanges {
  readonly repository: GitRepository;
  readonly branch: string | null;
  readonly changes: WorkingChange[];
  readonly readOriginal: (path: string) => Promise<Uint8Array | null>;
}

function contains(outer: vscode.Uri, inner: vscode.Uri): boolean {
  return (
    isSamePath(outer.path, inner.path, IGNORE_PATH_CASE) ||
    pathBelow(outer.path, inner.path, IGNORE_PATH_CASE) !== null
  );
}

export async function repositoryFor(
  api: GitApi | null,
  root: vscode.Uri,
): Promise<GitRepository | null> {
  if (api === null) {
    return null;
  }
  const containing = api.repositories
    .filter((repository) => contains(repository.rootUri, root))
    .sort((left, right) => right.rootUri.path.length - left.rootUri.path.length);
  return containing[0] ?? (await api.openRepository(root).catch(() => null));
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  return vscode.workspace.fs.stat(uri).then(
    (stat) => (stat.type & vscode.FileType.File) !== 0,
    () => false,
  );
}

export async function repositoryChanges(
  api: GitApi | null,
  root: vscode.Uri,
): Promise<RepositoryChanges | null> {
  const repository = await repositoryFor(api, root);
  if (repository === null) {
    return null;
  }
  await repository.status();
  const tracked = await repository.diffWithHEAD();
  const untracked = repository.state.workingTreeChanges.filter(
    (change) => change.status === GIT_STATUS_UNTRACKED,
  );
  const uris = new Map<string, vscode.Uri>();
  for (const change of [...tracked, ...untracked]) {
    for (const uri of [change.uri, change.originalUri, change.renameUri]) {
      if (uri !== undefined) {
        uris.set(uri.toString(), uri);
      }
    }
  }
  const changes: WorkingChange[] = [];
  for (const uri of uris.values()) {
    const path = pathBelow(root.path, uri.path, IGNORE_PATH_CASE);
    if (path !== null) {
      changes.push({ path, exists: await exists(uri) });
    }
  }
  return {
    repository,
    branch: repository.state.HEAD?.name ?? null,
    changes,
    readOriginal: async (path) => {
      const uri = vscode.Uri.joinPath(root, ...path.split('/'));
      return repository.buffer('HEAD', uri.fsPath).then(
        (bytes) => new Uint8Array(bytes),
        () => null,
      );
    },
  };
}
