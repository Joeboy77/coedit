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
  return path === null ? null : { scope: { root, onlyFiles: new Set([path]) }, focus: uri };
}

export function folderShareRequest(uri: vscode.Uri): ShareRequest {
  return { scope: { root: uri } };
}

export function labelOf(request: ShareRequest): string {
  const { root, onlyFiles } = request.scope;
  if (onlyFiles?.size === 1) {
    return [...onlyFiles][0] ?? 'this file';
  }
  return (
    root.path
      .split('/')
      .filter((part) => part !== '')
      .pop() ?? 'this folder'
  );
}
