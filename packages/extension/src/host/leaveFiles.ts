import * as vscode from 'vscode';
import { decodeLeaveState, encodeLeaveState, type LeftFile } from './returnMerge.js';

const SAFE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export interface LeaveStore {
  read(roomId: string): Promise<Map<string, LeftFile>>;
  write(roomId: string, files: readonly LeftFile[]): Promise<void>;
  clear(roomId: string): Promise<void>;
}

export function fileLeaveStore(base: vscode.Uri): LeaveStore {
  const folder = vscode.Uri.joinPath(base, 'kept');
  const fileOf = (roomId: string): vscode.Uri | null =>
    SAFE_NAME.test(roomId) ? vscode.Uri.joinPath(folder, `${roomId}.json`) : null;
  return {
    read: async (roomId) => {
      const uri = fileOf(roomId);
      const bytes =
        uri === null
          ? null
          : await vscode.workspace.fs.readFile(uri).then(
              (value) => value,
              () => null,
            );
      return bytes === null ? new Map() : decodeLeaveState(roomId, bytes);
    },
    write: async (roomId, files) => {
      const uri = fileOf(roomId);
      if (uri === null) {
        return;
      }
      await vscode.workspace.fs.createDirectory(folder);
      await vscode.workspace.fs.writeFile(uri, encodeLeaveState(roomId, files, Date.now()));
    },
    clear: async (roomId) => {
      const uri = fileOf(roomId);
      if (uri !== null) {
        await vscode.workspace.fs.delete(uri).then(
          () => undefined,
          () => undefined,
        );
      }
    },
  };
}
