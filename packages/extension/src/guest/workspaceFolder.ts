import * as vscode from 'vscode';
import {
  COEDIT_SCHEME,
  CoEditFileSystemProvider,
  isRoomUri,
  roomAuthority,
} from '../fs/coeditFileSystemProvider.js';

export function roomFolderUri(roomId: string): vscode.Uri {
  return CoEditFileSystemProvider.uriFor(roomId, '');
}

function folderIndex(roomId: string): number {
  return (vscode.workspace.workspaceFolders ?? []).findIndex((folder) =>
    isRoomUri(folder.uri, roomId),
  );
}

export function hasRoomFolder(roomId: string): boolean {
  return folderIndex(roomId) >= 0;
}

export function shouldAddRoomFolder(): boolean {
  return vscode.workspace.getConfiguration('coedit').get<boolean>('addWorkspaceFolder', true);
}

export function addRoomFolder(roomId: string, name: string): boolean {
  if (hasRoomFolder(roomId)) {
    return true;
  }
  const count = vscode.workspace.workspaceFolders?.length ?? 0;
  return vscode.workspace.updateWorkspaceFolders(count, 0, { uri: roomFolderUri(roomId), name });
}

export function removeRoomFolder(roomId: string): void {
  const index = folderIndex(roomId);
  if (index >= 0) {
    vscode.workspace.updateWorkspaceFolders(index, 1);
  }
}

export function staleRoomFolders(keep: string | null): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter(
      (folder) =>
        folder.uri.scheme === COEDIT_SCHEME &&
        (keep === null || roomAuthority(folder.uri.authority) !== roomAuthority(keep)),
    )
    .map((folder) => folder.uri.authority);
}
