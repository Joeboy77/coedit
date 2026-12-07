import * as vscode from 'vscode';
import type { PendingStore } from './offlineEdits.js';

const SAFE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function filePendingStore(base: vscode.Uri): PendingStore {
  const folderOf = (roomId: string): vscode.Uri | null =>
    SAFE_NAME.test(roomId) ? vscode.Uri.joinPath(base, 'pending', roomId) : null;
  const fileOf = (roomId: string, fileId: string): vscode.Uri | null => {
    const folder = folderOf(roomId);
    return folder === null || !SAFE_NAME.test(fileId)
      ? null
      : vscode.Uri.joinPath(folder, `${fileId}.yjs`);
  };
  return {
    read: async (roomId, fileId) => {
      const uri = fileOf(roomId, fileId);
      return uri === null
        ? null
        : vscode.workspace.fs.readFile(uri).then(
            (bytes) => bytes,
            () => null,
          );
    },
    write: async (roomId, fileId, bytes) => {
      const folder = folderOf(roomId);
      const uri = fileOf(roomId, fileId);
      if (folder === null || uri === null) {
        return;
      }
      await vscode.workspace.fs.createDirectory(folder);
      await vscode.workspace.fs.writeFile(uri, bytes);
    },
    clear: async (roomId) => {
      const folder = folderOf(roomId);
      if (folder !== null) {
        await vscode.workspace.fs.delete(folder, { recursive: true }).then(
          () => undefined,
          () => undefined,
        );
      }
    },
  };
}
