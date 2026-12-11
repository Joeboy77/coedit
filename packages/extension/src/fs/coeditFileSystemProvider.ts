import { LOCAL_ORIGIN, readNotebook, serializeIpynb, toBase64 } from '@coedit/core';
import * as vscode from 'vscode';
import type * as Y from 'yjs';
import { replaceText } from '../binding/replaceText.js';
import {
  GuestFileError,
  type GuestFiles,
  type PathChange,
  type SharedEntry,
} from '../guest/guestFiles.js';
import { TimeoutError } from '../session/timeout.js';

export const COEDIT_SCHEME = 'coedit';

export function roomAuthority(roomId: string): string {
  return roomId.toLowerCase();
}

export function isRoomUri(uri: vscode.Uri, roomId: string): boolean {
  return uri.scheme === COEDIT_SCHEME && uri.authority.toLowerCase() === roomAuthority(roomId);
}

export const FS_MESSAGES = {
  protected: 'Protected by host',
  viewer: 'You are viewing this session and cannot edit.',
  readOnly: 'Binary and very large files are read-only in a CoEdit session.',
  forbidden: 'The host did not allow this change.',
  invalidPath: 'This name cannot be used in a shared folder.',
  tooLarge: 'This file is too large to share.',
  unavailable: 'The host did not answer. Try again in a moment.',
  hostAway: 'The host is away. This needs their computer, so try again when they are back.',
  suggesting:
    'You are suggesting changes, so you cannot create, rename or delete files. Ask an editor or the host.',
} as const;

export type DraftText = (fileId: string) => Promise<Y.Text | null>;

export interface Mount {
  readonly uri: vscode.Uri;
  setReadOnly(readOnly: boolean): void;
  setDrafts(drafts: DraftText | null): void;
  dispose(): void;
}

interface MountedRoom {
  readonly files: GuestFiles;
  readonly mountedAt: number;
  readonly mtimes: Map<string, number>;
  readonly stop: () => void;
  readOnly: boolean;
  drafts: DraftText | null;
}

interface Resolved {
  readonly room: MountedRoom;
  readonly path: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const CHANGE_TYPES: Record<PathChange['kind'], vscode.FileChangeType> = {
  created: vscode.FileChangeType.Created,
  changed: vscode.FileChangeType.Changed,
  deleted: vscode.FileChangeType.Deleted,
};

function failure(error: unknown, uri: vscode.Uri): vscode.FileSystemError {
  if (error instanceof vscode.FileSystemError) {
    return error;
  }
  if (error instanceof TimeoutError) {
    return vscode.FileSystemError.Unavailable(FS_MESSAGES.unavailable);
  }
  if (!(error instanceof GuestFileError)) {
    return vscode.FileSystemError.Unavailable(uri);
  }
  switch (error.code) {
    case 'not_found':
      return vscode.FileSystemError.FileNotFound(uri);
    case 'exists':
      return vscode.FileSystemError.FileExists(uri);
    case 'protected':
      return vscode.FileSystemError.NoPermissions(FS_MESSAGES.protected);
    case 'forbidden':
      return vscode.FileSystemError.NoPermissions(FS_MESSAGES.forbidden);
    case 'invalid_path':
      return vscode.FileSystemError.NoPermissions(FS_MESSAGES.invalidPath);
    case 'too_large':
      return vscode.FileSystemError.NoPermissions(FS_MESSAGES.tooLarge);
    case 'timeout':
      return vscode.FileSystemError.Unavailable(FS_MESSAGES.unavailable);
    case 'host_away':
      return vscode.FileSystemError.Unavailable(FS_MESSAGES.hostAway);
    case 'failed':
      return vscode.FileSystemError.Unavailable(uri);
  }
}

async function guarded<T>(uri: vscode.Uri, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw failure(error, uri);
  }
}

export class CoEditFileSystemProvider implements vscode.FileSystemProvider {
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  private readonly rooms = new Map<string, MountedRoom>();

  readonly onDidChangeFile = this.changes.event;

  static uriFor(roomId: string, path: string): vscode.Uri {
    return vscode.Uri.from({ scheme: COEDIT_SCHEME, authority: roomId, path: `/${path}` });
  }

  mount(roomId: string, files: GuestFiles, readOnly: boolean): Mount {
    const room: MountedRoom = {
      files,
      readOnly,
      drafts: null,
      mountedAt: Date.now(),
      mtimes: new Map(),
      stop: files.onDidChangePaths.on((paths) => {
        this.announce(roomId, room, paths);
      }),
    };
    const authority = roomAuthority(roomId);
    this.rooms.get(authority)?.stop();
    this.rooms.set(authority, room);
    const uri = CoEditFileSystemProvider.uriFor(roomId, '');
    return {
      uri,
      setReadOnly: (value) => {
        if (room.readOnly !== value) {
          room.readOnly = value;
          this.announce(
            roomId,
            room,
            files.entries().map(({ entry }) => ({ path: entry.path, kind: 'changed' })),
          );
        }
      },
      setDrafts: (drafts) => {
        room.drafts = drafts;
      },
      dispose: () => {
        if (this.rooms.get(authority) === room) {
          room.stop();
          this.rooms.delete(authority);
          this.changes.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
        }
      },
    };
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const { room, path } = this.resolve(uri);
    if (path === '') {
      return {
        type: vscode.FileType.Directory,
        ctime: room.mountedAt,
        mtime: room.mountedAt,
        size: 0,
        ...(room.readOnly ? { permissions: vscode.FilePermission.Readonly } : {}),
      };
    }
    const shared = this.existing(room, path, uri);
    const { entry } = shared;
    const text = room.files.loadedText(shared.fileId);
    const readOnly =
      room.readOnly ||
      entry.readOnly ||
      entry.protected ||
      (entry.kind === 'notebook' && room.drafts !== null);
    return {
      type: entry.kind === 'dir' ? vscode.FileType.Directory : vscode.FileType.File,
      ctime: room.mountedAt,
      mtime: room.mtimes.get(path) ?? room.mountedAt,
      size: text === null ? entry.size : encoder.encode(text.toJSON()).byteLength,
      ...(readOnly ? { permissions: vscode.FilePermission.Readonly } : {}),
    };
  }

  readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
    const { room, path } = this.resolve(uri);
    if (path !== '' && this.existing(room, path, uri).entry.kind !== 'dir') {
      throw vscode.FileSystemError.FileNotADirectory(uri);
    }
    const prefixLength = path === '' ? 0 : path.length + 1;
    return room.files
      .children(path)
      .map(({ entry }) => [
        entry.path.slice(prefixLength),
        entry.kind === 'dir' ? vscode.FileType.Directory : vscode.FileType.File,
      ]);
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const { room, path } = this.resolve(uri);
    const shared = this.existing(room, path, uri);
    const { entry } = shared;
    if (entry.kind === 'dir') {
      throw vscode.FileSystemError.FileIsADirectory(uri);
    }
    if (entry.protected) {
      throw vscode.FileSystemError.NoPermissions(FS_MESSAGES.protected);
    }
    if (entry.kind === 'binary') {
      return guarded(uri, () => room.files.readBlob(shared.fileId));
    }
    if (entry.kind === 'notebook') {
      const doc = await guarded(uri, () => room.files.openDoc(shared.fileId));
      return encoder.encode(serializeIpynb(readNotebook(doc)));
    }
    const text = await guarded(uri, () => room.files.openText(shared.fileId));
    return encoder.encode(text.toJSON());
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { readonly create: boolean; readonly overwrite: boolean },
  ): Promise<void> {
    const suggesting = this.resolve(uri);
    const { drafts } = suggesting.room;
    if (drafts !== null && !suggesting.room.readOnly) {
      const existing = suggesting.room.files.entryAt(suggesting.path);
      if (existing === null || !options.overwrite || existing.entry.kind === 'notebook') {
        throw vscode.FileSystemError.NoPermissions(FS_MESSAGES.suggesting);
      }
      this.requireEditable(existing, uri);
      const draft = await guarded(uri, () => drafts(existing.fileId));
      if (draft === null) {
        throw vscode.FileSystemError.NoPermissions(FS_MESSAGES.suggesting);
      }
      replaceText(draft, decoder.decode(content), LOCAL_ORIGIN);
      suggesting.room.mtimes.set(
        suggesting.path,
        Math.max(Date.now(), (suggesting.room.mtimes.get(suggesting.path) ?? 0) + 1),
      );
      return;
    }
    const { room, path } = this.resolveWritable(uri);
    const shared = room.files.entryAt(path);
    if (shared === null) {
      if (!options.create) {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
      await guarded(uri, () =>
        room.files.apply({
          op: 'create',
          path,
          kind: 'file',
          ...(content.byteLength > 0 ? { content: toBase64(content) } : {}),
        }),
      );
      return;
    }
    if (!options.overwrite) {
      throw vscode.FileSystemError.FileExists(uri);
    }
    this.requireEditable(shared, uri);
    if (shared.entry.kind === 'notebook') {
      room.files.save(shared.fileId);
      room.mtimes.set(path, Math.max(Date.now(), (room.mtimes.get(path) ?? 0) + 1));
      return;
    }
    const text = await guarded(uri, () => room.files.openText(shared.fileId));
    replaceText(text, decoder.decode(content), LOCAL_ORIGIN);
    room.files.save(shared.fileId);
    room.mtimes.set(path, Math.max(Date.now(), (room.mtimes.get(path) ?? 0) + 1));
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    const { room, path } = this.resolveWritable(uri);
    await guarded(uri, () => room.files.apply({ op: 'create', path, kind: 'dir' }));
  }

  async delete(uri: vscode.Uri): Promise<void> {
    const { room, path } = this.resolveWritable(uri);
    if (path === '') {
      throw vscode.FileSystemError.NoPermissions(FS_MESSAGES.forbidden);
    }
    this.requireDeletable(this.existing(room, path, uri));
    await guarded(uri, () => room.files.apply({ op: 'delete', path }));
  }

  async rename(
    oldUri: vscode.Uri,
    newUri: vscode.Uri,
    options: { readonly overwrite: boolean },
  ): Promise<void> {
    const from = this.resolveWritable(oldUri);
    const to = this.resolveWritable(newUri);
    if (from.room !== to.room || from.path === '' || to.path === '') {
      throw vscode.FileSystemError.NoPermissions(FS_MESSAGES.forbidden);
    }
    this.requireDeletable(this.existing(from.room, from.path, oldUri));
    if (to.room.files.entryAt(to.path) !== null) {
      throw options.overwrite
        ? vscode.FileSystemError.NoPermissions(FS_MESSAGES.forbidden)
        : vscode.FileSystemError.FileExists(newUri);
    }
    await guarded(oldUri, () =>
      from.room.files.apply({ op: 'rename', from: from.path, to: to.path }),
    );
  }

  private resolve(uri: vscode.Uri): Resolved {
    const room = this.rooms.get(uri.authority.toLowerCase());
    const path = room?.files.pathOfUri(uri) ?? null;
    if (room === undefined || path === null) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return { room, path };
  }

  private resolveWritable(uri: vscode.Uri): Resolved {
    const resolved = this.resolve(uri);
    if (resolved.room.readOnly) {
      throw vscode.FileSystemError.NoPermissions(FS_MESSAGES.viewer);
    }
    if (resolved.room.drafts !== null) {
      throw vscode.FileSystemError.NoPermissions(FS_MESSAGES.suggesting);
    }
    return resolved;
  }

  private existing(room: MountedRoom, path: string, uri: vscode.Uri): SharedEntry {
    const shared = room.files.entryAt(path);
    if (shared === null) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return shared;
  }

  private requireEditable(shared: SharedEntry, uri: vscode.Uri): void {
    if (shared.entry.kind === 'dir') {
      throw vscode.FileSystemError.FileIsADirectory(uri);
    }
    if (shared.entry.protected) {
      throw vscode.FileSystemError.NoPermissions(FS_MESSAGES.protected);
    }
    if (shared.entry.readOnly) {
      throw vscode.FileSystemError.NoPermissions(FS_MESSAGES.readOnly);
    }
  }

  private requireDeletable(shared: SharedEntry): void {
    if (shared.entry.protected) {
      throw vscode.FileSystemError.NoPermissions(FS_MESSAGES.protected);
    }
  }

  private announce(roomId: string, room: MountedRoom, changes: readonly PathChange[]): void {
    const now = Date.now();
    const events = changes.map(({ path, kind }): vscode.FileChangeEvent => {
      if (kind === 'deleted') {
        room.mtimes.delete(path);
      } else {
        room.mtimes.set(path, Math.max(now, (room.mtimes.get(path) ?? 0) + 1));
      }
      return { type: CHANGE_TYPES[kind], uri: CoEditFileSystemProvider.uriFor(roomId, path) };
    });
    if (events.length > 0) {
      this.changes.fire(events);
    }
  }
}
