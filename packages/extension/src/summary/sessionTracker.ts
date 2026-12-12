import {
  AcceptedSuggestion,
  cellIds,
  cellSource,
  isNotebookDoc,
  NOTEBOOK_KEYS,
  outputsMap,
  readManifest,
  REMOTE_ORIGIN,
  ROOM_MAPS,
  type AppliedUpdate,
  type Emitter,
  type FsOperation,
  type ManifestEntry,
  type Unsubscribe,
} from '@coedit/core';
import type * as Y from 'yjs';
import { countLines, type LineCount } from './lineCount.js';

export type FileStatus = 'edited' | 'created' | 'deleted' | 'renamed';

export interface FileSummary {
  readonly path: string;
  readonly from: string | null;
  readonly status: FileStatus;
  readonly lines: LineCount | null;
  readonly people: readonly string[];
}

export interface TrackerOptions {
  readonly roomDoc: Y.Doc;
  readonly hostUserId: string;
  readonly applied: Emitter<AppliedUpdate>;
  readonly nameOf: (userId: string) => string | null;
}

interface TrackedFile {
  readonly first: string | null;
  path: string;
  gone: boolean;
  before: string | null;
  after: string | null;
  doc: Y.Doc | null;
  stop: Unsubscribe;
  readonly edits: Map<string, number>;
  readonly actors: Set<string>;
}

function contentOf(doc: Y.Doc): string {
  return isNotebookDoc(doc)
    ? cellIds(doc)
        .map((id) => cellSource(doc, id)?.toJSON() ?? '')
        .join('\n')
    : doc.getText('content').toJSON();
}

function changesContent(doc: Y.Doc, transaction: Y.Transaction): boolean {
  const changed = [...transaction.changed.keys()] as unknown[];
  if (!isNotebookDoc(doc)) {
    return changed.length > 0;
  }
  const ignored: readonly unknown[] = [outputsMap(doc), doc.getMap(NOTEBOOK_KEYS.info)];
  return changed.some((type) => !ignored.includes(type));
}

function isFile(entry: ManifestEntry): boolean {
  return entry.kind !== 'dir' && !entry.protected;
}

export class SessionTracker {
  private readonly files = new Map<string, TrackedFile>();
  private readonly names = new Map<string, string>();
  private readonly awaiting = new Set<string>();
  private readonly stops: Unsubscribe[] = [];
  private following = false;

  constructor(private readonly options: TrackerOptions) {
    this.stops.push(
      options.applied.on((applied) => {
        if (this.awaiting.delete(applied.docId)) {
          this.credit(applied.docId, applied.from);
        }
      }),
    );
  }

  start(): void {
    for (const [fileId, entry] of readManifest(this.options.roomDoc)) {
      if (isFile(entry)) {
        this.fileOf(fileId, entry.path, entry.path);
      }
    }
    this.following = true;
    const manifest = this.options.roomDoc.getMap<unknown>(ROOM_MAPS.manifest);
    const observer = (): void => {
      if (this.following) {
        this.readPaths();
      }
    };
    manifest.observe(observer);
    this.stops.push(() => {
      manifest.unobserve(observer);
    });
  }

  async withoutFollowing(work: () => Promise<void>): Promise<void> {
    this.following = false;
    try {
      await work();
    } finally {
      const manifest = readManifest(this.options.roomDoc);
      for (const [fileId, file] of [...this.files]) {
        if (!file.gone && !manifest.has(fileId)) {
          file.stop();
          this.files.delete(fileId);
        }
      }
      for (const [fileId, entry] of manifest) {
        if (isFile(entry) && !this.files.has(fileId)) {
          this.fileOf(fileId, entry.path, entry.path);
        }
      }
      this.following = true;
    }
  }

  addDoc(fileId: string, doc: Y.Doc): void {
    const path = readManifest(this.options.roomDoc).get(fileId)?.path;
    if (path === undefined) {
      return;
    }
    const file = this.files.get(fileId) ?? this.fileOf(fileId, path, this.following ? null : path);
    file.stop();
    file.doc = doc;
    file.before ??= file.first === null ? '' : contentOf(doc);
    const onTransaction = (transaction: Y.Transaction): void => {
      if (!changesContent(doc, transaction)) {
        return;
      }
      const { origin } = transaction as { origin: unknown };
      if (origin === REMOTE_ORIGIN) {
        this.awaiting.add(fileId);
      } else {
        this.credit(
          fileId,
          origin instanceof AcceptedSuggestion ? origin.authorId : this.options.hostUserId,
        );
      }
    };
    doc.on('afterTransaction', onTransaction);
    file.stop = () => {
      doc.off('afterTransaction', onTransaction);
    };
  }

  removeDoc(fileId: string): void {
    const file = this.files.get(fileId);
    if (file?.doc !== null && file?.doc !== undefined) {
      file.after = contentOf(file.doc);
      file.stop();
      file.stop = () => undefined;
      file.doc = null;
    }
  }

  credit(fileId: string, userId: string): void {
    const file = this.files.get(fileId);
    if (file !== undefined) {
      file.edits.set(userId, (file.edits.get(userId) ?? 0) + 1);
      this.remember(userId);
    }
  }

  undone(fileId: string, userId: string): void {
    const edits = this.files.get(fileId)?.edits;
    for (const id of [userId, this.options.hostUserId]) {
      edits?.set(id, Math.max(0, (edits.get(id) ?? 0) - 1));
    }
  }

  returned(fileId: string, before: string, userIds: readonly string[]): void {
    const file = this.files.get(fileId);
    if (file !== undefined) {
      file.before = before;
      for (const userId of userIds) {
        this.credit(fileId, userId);
      }
    }
  }

  performed(userId: string, operation: FsOperation): void {
    const path = operation.op === 'rename' ? operation.to : operation.path;
    for (const file of this.files.values()) {
      if (
        (file.path === path || file.path.startsWith(`${path}/`)) &&
        file.gone === (operation.op === 'delete')
      ) {
        file.actors.add(userId);
        this.remember(userId);
      }
    }
  }

  nameOf(userId: string): string {
    this.remember(userId);
    return this.names.get(userId) ?? 'Someone';
  }

  summary(): FileSummary[] {
    const summaries: FileSummary[] = [];
    for (const file of this.files.values()) {
      const summary = this.summaryOf(file);
      if (summary !== null) {
        summaries.push(summary);
      }
    }
    return summaries.sort((left, right) => left.path.localeCompare(right.path));
  }

  dispose(): void {
    for (const stop of this.stops.splice(0)) {
      stop();
    }
    for (const file of this.files.values()) {
      file.stop();
    }
    this.files.clear();
  }

  private summaryOf(file: TrackedFile): FileSummary | null {
    if (file.gone && file.first === null) {
      return null;
    }
    const after = file.gone ? '' : file.doc === null ? file.after : contentOf(file.doc);
    const lines = file.before === null || after === null ? null : countLines(file.before, after);
    const edited = lines !== null && lines.added + lines.removed > 0;
    const status: FileStatus | null = file.gone
      ? 'deleted'
      : file.first === null
        ? 'created'
        : file.first !== file.path
          ? 'renamed'
          : edited
            ? 'edited'
            : null;
    if (status === null) {
      return null;
    }
    const authors = [...file.edits].filter(([, count]) => count > 0).map(([userId]) => userId);
    const people = new Set([...file.actors, ...(edited ? authors : [])]);
    if (people.size === 0) {
      people.add(this.options.hostUserId);
    }
    return {
      path: file.path,
      from: status === 'renamed' ? file.first : null,
      status,
      lines: edited ? lines : null,
      people: [...new Set([...people].map((userId) => this.nameOf(userId)))].sort((left, right) =>
        left.localeCompare(right),
      ),
    };
  }

  private readPaths(): void {
    const manifest = readManifest(this.options.roomDoc);
    for (const [fileId, file] of this.files) {
      const entry = manifest.get(fileId);
      if (entry === undefined) {
        file.gone = true;
      } else {
        file.gone = false;
        file.path = entry.path;
      }
    }
    for (const [fileId, entry] of manifest) {
      if (isFile(entry) && !this.files.has(fileId)) {
        const replaced = [...this.files].find(([, file]) => file.gone && file.path === entry.path);
        if (replaced === undefined) {
          this.fileOf(fileId, entry.path, null);
        } else {
          const [oldId, file] = replaced;
          this.files.delete(oldId);
          this.files.set(fileId, file);
          file.gone = false;
        }
      }
    }
  }

  private fileOf(fileId: string, path: string, first: string | null): TrackedFile {
    const file: TrackedFile = {
      first,
      path,
      gone: false,
      before: null,
      after: null,
      doc: null,
      stop: () => undefined,
      edits: new Map(),
      actors: new Set(),
    };
    this.files.set(fileId, file);
    return file;
  }

  private remember(userId: string): void {
    const name = this.options.nameOf(userId);
    if (name !== null) {
      this.names.set(userId, name);
    }
  }
}
