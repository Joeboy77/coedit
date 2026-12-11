import {
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  fromBase64,
  isNotebookDoc,
  MAX_RUN_CELLS,
  normaliseSharedPath,
  readManifest,
  ROOM_MAPS,
  type FileError,
  type FileMessageType,
  type FilePayload,
  type FsOperation,
  type ManifestEntry,
  type ReceivedMessage,
  type StoredDocs,
  type Unsubscribe,
} from '@coedit/core';
import { randomId } from '@coedit/protocol';
import type * as vscode from 'vscode';
import * as Y from 'yjs';
import type { SharedTexts } from '../files/sharedTexts.js';
import { isRoomUri } from '../fs/coeditFileSystemProvider.js';
import type { DocTracker } from '../host/hostFiles.js';
import type { RoomConnection } from '../session/roomConnection.js';
import { withTimeout } from '../session/timeout.js';
import type { OfflineEdits } from './offlineEdits.js';

export const GUEST_REQUEST_TIMEOUT_MS = 15_000;

export interface PathChange {
  readonly path: string;
  readonly kind: 'created' | 'changed' | 'deleted';
}

export interface SharedEntry {
  readonly fileId: string;
  readonly entry: ManifestEntry;
}

export interface GuestFilesOptions {
  readonly roomId: string;
  readonly hostUserId: string;
  readonly roomDoc: Y.Doc;
  readonly connection: RoomConnection;
  readonly texts: SharedTexts;
  readonly uriOf: (path: string) => vscode.Uri;
  readonly requestTimeoutMs?: number;
  readonly offline?: OfflineEdits;
  readonly keptRoom?: KeptRoomAccess;
  readonly docs?: DocTracker;
}

export interface KeptRoomAccess {
  readonly stored: Pick<StoredDocs, 'load'>;
  isKept(): boolean;
  isHostPresent(): boolean;
}

export class GuestFileError extends Error {
  constructor(readonly code: FileError | 'timeout' | 'host_away') {
    super(code);
    this.name = 'GuestFileError';
  }
}

type ReplyType = 'blob-data' | 'fs-result';

interface PendingRequest {
  readonly type: ReplyType;
  readonly settle: (payload: FilePayload<ReplyType>) => void;
  readonly reject: (error: Error) => void;
}

function sameEntry(first: ManifestEntry, second: ManifestEntry): boolean {
  return (
    first.path === second.path &&
    first.kind === second.kind &&
    first.size === second.size &&
    first.readOnly === second.readOnly &&
    first.protected === second.protected
  );
}

export class GuestFiles {
  readonly onDidChangePaths = new Emitter<readonly PathChange[]>();

  private byPath = new Map<string, SharedEntry>();
  private readonly docs = new Map<string, Y.Doc>();
  private readonly opening = new Map<string, Promise<Y.Doc>>();
  private readonly fromStore = new Set<string>();
  private readonly requests = new Map<string, PendingRequest>();
  private readonly unsubscribes: Unsubscribe[] = [];
  private disposed = false;

  constructor(private readonly options: GuestFilesOptions) {
    this.byPath = this.index();
    const manifest = options.roomDoc.getMap<unknown>(ROOM_MAPS.manifest);
    const onManifest = (): void => {
      this.refresh();
    };
    manifest.observe(onManifest);
    this.unsubscribes.push(
      () => {
        manifest.unobserve(onManifest);
      },
      options.connection.client.onMessage.on((message) => {
        this.receive(message);
      }),
    );
    options.texts.setLoader({
      locate: (fileId) => {
        const shared = this.byId(fileId);
        return shared === null ? null : options.uriOf(shared.entry.path);
      },
      pathOf: (fileId) => this.byId(fileId)?.entry.path ?? null,
      fileIdAt: (uri) => {
        const path = this.pathOfUri(uri);
        const shared = path === null ? null : this.entryAt(path);
        return shared?.entry.kind === 'text' && !shared.entry.protected ? shared.fileId : null;
      },
      load: async (fileId) => {
        await this.openText(fileId);
      },
    });
  }

  entryAt(path: string): SharedEntry | null {
    return this.byPath.get(path) ?? null;
  }

  children(directory: string): SharedEntry[] {
    const prefix = directory === '' ? '' : `${directory}/`;
    return [...this.byPath.values()].filter(
      ({ entry }) =>
        entry.path.startsWith(prefix) && !entry.path.slice(prefix.length).includes('/'),
    );
  }

  entries(): SharedEntry[] {
    return [...this.byPath.values()];
  }

  pathOfUri(uri: vscode.Uri): string | null {
    if (!isRoomUri(uri, this.options.roomId)) {
      return null;
    }
    if (uri.path === '/' || uri.path === '') {
      return '';
    }
    return normaliseSharedPath(uri.path.slice(1));
  }

  loadedText(fileId: string): Y.Text | null {
    const doc = this.docs.get(fileId);
    return doc === undefined || isNotebookDoc(doc) ? null : doc.getText('content');
  }

  loadedDoc(fileId: string): Y.Doc | null {
    return this.docs.get(fileId) ?? null;
  }

  async openText(fileId: string): Promise<Y.Text> {
    const doc = await this.openDoc(fileId);
    const text = doc.getText('content');
    const current = this.byId(fileId);
    if (current?.entry.kind === 'text' && this.options.texts.get(fileId) === null) {
      this.options.texts.add(fileId, this.options.uriOf(current.entry.path), text);
    }
    return text;
  }

  async openDoc(fileId: string): Promise<Y.Doc> {
    const loaded = this.docs.get(fileId);
    if (
      loaded !== undefined &&
      (this.options.connection.registry.isSynced(fileId) || this.fromStore.has(fileId))
    ) {
      return loaded;
    }
    const pending = this.opening.get(fileId);
    if (pending !== undefined) {
      return pending;
    }
    const opening = this.startOpening(fileId).finally(() => {
      this.opening.delete(fileId);
    });
    this.opening.set(fileId, opening);
    return opening;
  }

  async runCells(fileId: string, cellIds: readonly string[]): Promise<void> {
    this.requireHost();
    const requestId = randomId();
    this.send('cell-run', { requestId, fileId, cellIds: cellIds.slice(0, MAX_RUN_CELLS) });
    const result = await this.await(requestId, 'fs-result');
    if (!result.ok) {
      throw new GuestFileError(result.error);
    }
  }

  async readBlob(fileId: string): Promise<Uint8Array> {
    this.requireHost();
    const requestId = randomId();
    this.send('blob-read', { requestId, fileId });
    const result = await this.await(requestId, 'blob-data');
    if (!result.ok) {
      throw new GuestFileError(result.error);
    }
    return fromBase64(result.data);
  }

  async apply(operation: FsOperation): Promise<void> {
    this.requireHost();
    const requestId = randomId();
    this.send('fs-op', { requestId, operation });
    const result = await this.await(requestId, 'fs-result');
    if (!result.ok) {
      throw new GuestFileError(result.error);
    }
  }

  save(fileId: string): void {
    this.send('save', { fileId });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    for (const fileId of [...this.docs.keys()]) {
      this.forget(fileId);
    }
    for (const request of this.requests.values()) {
      request.reject(new GuestFileError('failed'));
    }
    this.requests.clear();
    this.options.texts.setLoader(null);
    this.onDidChangePaths.clear();
  }

  private hostAway(): boolean {
    const kept = this.options.keptRoom;
    return kept !== undefined && kept.isKept() && !kept.isHostPresent();
  }

  private requireHost(): void {
    if (this.hostAway()) {
      throw new GuestFileError('host_away');
    }
  }

  private async loadStored(fileId: string, doc: Y.Doc): Promise<boolean> {
    const kept = this.options.keptRoom;
    if (!kept?.isKept()) {
      return false;
    }
    const state = await kept.stored.load(fileId, doc);
    if (state.available) {
      this.fromStore.add(fileId);
    }
    return state.available;
  }

  private byId(fileId: string): SharedEntry | null {
    for (const shared of this.byPath.values()) {
      if (shared.fileId === fileId) {
        return shared;
      }
    }
    return null;
  }

  private async startOpening(fileId: string): Promise<Y.Doc> {
    const shared = this.byId(fileId);
    if (shared === null) {
      throw new GuestFileError('not_found');
    }
    if (shared.entry.protected) {
      throw new GuestFileError('protected');
    }
    const { registry } = this.options.connection;
    let doc = this.docs.get(fileId);
    if (doc === undefined) {
      doc = new Y.Doc({ guid: fileId });
      this.docs.set(fileId, doc);
      await this.options.offline?.restore(fileId, doc);
      registry.register(fileId, doc);
      this.options.offline?.track(fileId, doc);
      this.options.docs?.added(fileId, doc);
    }
    if (this.hostAway()) {
      const available = await this.loadStored(fileId, doc).catch(() => false);
      if (!available) {
        throw new GuestFileError('host_away');
      }
    } else {
      this.send('doc-open', { fileId });
      void this.loadStored(fileId, doc).catch(() => false);
      await withTimeout(
        registry.whenSynced(fileId),
        this.options.requestTimeoutMs ?? GUEST_REQUEST_TIMEOUT_MS,
        'The host did not send this file.',
      );
    }
    if (this.disposed || this.byId(fileId) === null) {
      throw new GuestFileError('not_found');
    }
    return doc;
  }

  private forget(fileId: string): void {
    this.fromStore.delete(fileId);
    this.options.docs?.removed(fileId);
    this.options.offline?.untrack(fileId);
    this.options.texts.remove(fileId);
    if (this.docs.delete(fileId)) {
      this.options.connection.registry.unregister(fileId);
    }
  }

  private send<T extends FileMessageType>(type: T, payload: FilePayload<T>): void {
    this.options.connection.client.send(
      type,
      this.options.roomId,
      encodeFilePayload(type, payload),
      this.options.hostUserId,
    );
  }

  private await<T extends ReplyType>(requestId: string, type: T): Promise<FilePayload<T>> {
    const timeoutMs = this.options.requestTimeoutMs ?? GUEST_REQUEST_TIMEOUT_MS;
    return new Promise<FilePayload<T>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requests.delete(requestId);
        reject(new GuestFileError('timeout'));
      }, timeoutMs);
      this.requests.set(requestId, {
        type,
        settle: (payload) => {
          clearTimeout(timer);
          resolve(payload as FilePayload<T>);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  private receive(message: ReceivedMessage): void {
    if (
      message.docId !== this.options.roomId ||
      message.from !== this.options.hostUserId ||
      (message.type !== 'blob-data' && message.type !== 'fs-result')
    ) {
      return;
    }
    const payload = decodeFilePayload(message.type, message.payload);
    if (payload === null) {
      return;
    }
    const request = this.requests.get(payload.requestId);
    if (request?.type === message.type) {
      this.requests.delete(payload.requestId);
      request.settle(payload);
    }
  }

  private index(): Map<string, SharedEntry> {
    const byPath = new Map<string, SharedEntry>();
    for (const [fileId, entry] of readManifest(this.options.roomDoc)) {
      const path = normaliseSharedPath(entry.path);
      if (path !== null && path === entry.path) {
        byPath.set(path, { fileId, entry });
      }
    }
    return byPath;
  }

  private refresh(): void {
    if (this.disposed) {
      return;
    }
    const previous = this.byPath;
    const next = this.index();
    this.byPath = next;
    const changes: PathChange[] = [];
    for (const [path, shared] of previous) {
      const now = next.get(path);
      if (now === undefined) {
        changes.push({ path, kind: 'deleted' });
      } else if (now.fileId !== shared.fileId || !sameEntry(now.entry, shared.entry)) {
        changes.push({ path, kind: 'changed' });
      }
    }
    for (const path of next.keys()) {
      if (!previous.has(path)) {
        changes.push({ path, kind: 'created' });
      }
    }
    const liveIds = new Map([...next.values()].map((shared) => [shared.fileId, shared]));
    for (const fileId of [...this.docs.keys()]) {
      const shared = liveIds.get(fileId);
      if (
        shared === undefined ||
        shared.entry.protected ||
        (shared.entry.kind !== 'text' && shared.entry.kind !== 'notebook')
      ) {
        this.forget(fileId);
      } else if (this.options.texts.get(fileId) !== null) {
        this.options.texts.move(fileId, this.options.uriOf(shared.entry.path));
      }
    }
    if (changes.length > 0) {
      this.onDidChangePaths.emit(changes);
    }
  }
}
