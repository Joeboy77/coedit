import * as vscode from 'vscode';
import type * as Y from 'yjs';

export const COEDIT_SCHEME = 'coedit';

interface MountedFile {
  readonly roomId: string;
  readonly path: string;
  readonly text: Y.Text;
  readonly ctime: number;
  mtime: number;
}

export interface Mount {
  readonly uri: vscode.Uri;
  dispose(): void;
}

const encoder = new TextEncoder();

export class CoEditFileSystemProvider implements vscode.FileSystemProvider {
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  private readonly files = new Map<string, MountedFile>();

  readonly onDidChangeFile = this.changes.event;

  static uriFor(roomId: string, path: string): vscode.Uri {
    return vscode.Uri.from({ scheme: COEDIT_SCHEME, authority: roomId, path: `/${path}` });
  }

  mount(roomId: string, path: string, text: Y.Text): Mount {
    const uri = CoEditFileSystemProvider.uriFor(roomId, path);
    const now = Date.now();
    this.files.set(uri.toString(), { roomId, path, text, ctime: now, mtime: now });
    return {
      uri,
      dispose: () => {
        this.files.delete(uri.toString());
      },
    };
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const file = this.files.get(uri.toString());
    if (file !== undefined) {
      return {
        type: vscode.FileType.File,
        ctime: file.ctime,
        mtime: file.mtime,
        size: encoder.encode(file.text.toJSON()).byteLength,
      };
    }
    if (uri.path === '/' && this.filesInRoom(uri.authority).length > 0) {
      return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
    }
    throw vscode.FileSystemError.FileNotFound(uri);
  }

  readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
    if (uri.path !== '/') {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return this.filesInRoom(uri.authority).map((file) => [file.path, vscode.FileType.File]);
  }

  readFile(uri: vscode.Uri): Uint8Array {
    const file = this.files.get(uri.toString());
    if (file === undefined) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return encoder.encode(file.text.toJSON());
  }

  writeFile(uri: vscode.Uri): void {
    const file = this.files.get(uri.toString());
    if (file === undefined) {
      throw vscode.FileSystemError.NoPermissions(
        'Only shared files can be saved in a CoEdit session.',
      );
    }
    file.mtime = Math.max(Date.now(), file.mtime + 1);
  }

  createDirectory(): void {
    throw vscode.FileSystemError.NoPermissions(
      'Creating folders in a CoEdit session is not available yet.',
    );
  }

  delete(): void {
    throw vscode.FileSystemError.NoPermissions(
      'Deleting files in a CoEdit session is not available yet.',
    );
  }

  rename(): void {
    throw vscode.FileSystemError.NoPermissions(
      'Renaming files in a CoEdit session is not available yet.',
    );
  }

  private filesInRoom(roomId: string): MountedFile[] {
    return [...this.files.values()].filter((file) => file.roomId === roomId);
  }
}
