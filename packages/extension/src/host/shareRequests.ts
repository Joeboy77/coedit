import { normaliseSharedPath } from '@coedit/core';
import * as vscode from 'vscode';
import type { ShareRequest } from '../session/hostSession.js';

export function relativeSharedPath(root: vscode.Uri, uri: vscode.Uri): string | null {
  if (root.scheme !== uri.scheme || root.authority !== uri.authority) {
    return null;
  }
  const rootPath = root.path.replace(/\/+$/, '');
  if (!uri.path.startsWith(`${rootPath}/`)) {
    return null;
  }
  return normaliseSharedPath(uri.path.slice(rootPath.length + 1));
}

export function fileShareRequest(uri: vscode.Uri): ShareRequest | null {
  const root = vscode.workspace.getWorkspaceFolder(uri)?.uri ?? vscode.Uri.joinPath(uri, '..');
  const path = relativeSharedPath(root, uri);
  return path === null ? null : { scope: { root, onlyPaths: new Set([path]) }, focus: uri };
}

function commonParent(uris: readonly vscode.Uri[]): vscode.Uri {
  const folders = uris.map((uri) =>
    uri.path
      .split('/')
      .filter((part) => part !== '')
      .slice(0, -1),
  );
  const [first = [], ...rest] = folders;
  let length = first.length;
  for (const folder of rest) {
    let index = 0;
    while (index < length && folder[index] === first[index]) {
      index += 1;
    }
    length = index;
  }
  const base = uris[0] ?? vscode.Uri.file('/');
  return base.with({ path: `/${first.slice(0, length).join('/')}` });
}

export function pickedShareRequest(uris: readonly vscode.Uri[]): ShareRequest | null {
  const first = uris[0];
  if (first === undefined) {
    return null;
  }
  const root = vscode.workspace.getWorkspaceFolder(first)?.uri ?? commonParent(uris);
  const paths = uris.map((uri) => relativeSharedPath(root, uri));
  if (paths.some((path) => path === null)) {
    return null;
  }
  return { scope: { root, onlyPaths: new Set(paths.filter((path) => path !== null)) } };
}

export function folderShareRequest(uri: vscode.Uri): ShareRequest {
  return { scope: { root: uri } };
}

export function labelOf(request: ShareRequest): string {
  const { root, onlyPaths } = request.scope;
  if (onlyPaths?.size === 1) {
    return [...onlyPaths][0] ?? 'this file';
  }
  if (onlyPaths !== undefined) {
    return `${String(onlyPaths.size)} picked files and folders`;
  }
  return (
    root.path
      .split('/')
      .filter((part) => part !== '')
      .pop() ?? 'this folder'
  );
}
