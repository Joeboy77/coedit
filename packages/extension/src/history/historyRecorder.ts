import {
  encodeHistoryRecord,
  REMOTE_ORIGIN,
  AcceptedSuggestion,
  type AppliedUpdate,
  type Emitter,
  type HistoryRecord,
} from '@coedit/core';
import * as Y from 'yjs';
import type { HistoryStore } from './historyStore.js';

export const HISTORY_FLUSH_MS = 1_000;

export interface HistoryRecorderOptions {
  readonly roomId: string;
  readonly label: string;
  readonly hostUserId: string;
  readonly store: HistoryStore;
  readonly applied: Emitter<AppliedUpdate>;
  readonly enabled: boolean;
  readonly now?: () => number;
  readonly flushMs?: number;
  readonly onError?: (error: unknown) => void;
  readonly nameOf?: (userId: string) => string | null;
}

interface TrackedDoc {
  readonly doc: Y.Doc;
  readonly stop: () => void;
}

export class HistoryRecorder {
  private readonly docs = new Map<string, TrackedDoc>();
  private readonly paths = new Map<string, string>();
  private readonly people = new Map<string, string>();
  private readonly pending: string[] = [];
  private readonly stopApplied: () => void;
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private on: boolean;
  private started = false;
  private disposed = false;

  constructor(private readonly options: HistoryRecorderOptions) {
    this.now = options.now ?? Date.now;
    this.on = options.enabled;
    this.stopApplied = options.applied.on((event) => {
      if (this.on && this.docs.has(event.docId)) {
        this.meet(event.from);
        this.push({
          kind: 'edit',
          ts: this.now(),
          docId: event.docId,
          userId: event.from,
          update: event.update,
        });
      }
    });
    if (this.on) {
      this.begin();
    }
  }

  get enabled(): boolean {
    return this.on;
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.on || this.disposed) {
      return;
    }
    this.on = enabled;
    if (enabled) {
      this.begin();
      for (const [docId, tracked] of this.docs) {
        this.pushBase(docId, tracked.doc);
      }
    }
  }

  addDoc(docId: string, doc: Y.Doc): void {
    this.removeDoc(docId);
    const observer = (update: Uint8Array, origin: unknown): void => {
      if (this.on && origin !== REMOTE_ORIGIN) {
        const userId =
          origin instanceof AcceptedSuggestion ? origin.authorId : this.options.hostUserId;
        this.meet(userId);
        this.push({
          kind: 'edit',
          ts: this.now(),
          docId,
          userId,
          update,
        });
      }
    };
    doc.on('update', observer);
    this.docs.set(docId, {
      doc,
      stop: () => {
        doc.off('update', observer);
      },
    });
    if (this.on) {
      this.pushBase(docId, doc);
    }
  }

  removeDoc(docId: string): void {
    this.docs.get(docId)?.stop();
    this.docs.delete(docId);
  }

  notePath(fileId: string, path: string): void {
    if (this.paths.get(fileId) === path) {
      return;
    }
    this.paths.set(fileId, path);
    if (this.on) {
      this.push({ kind: 'file', ts: this.now(), fileId, path });
    }
  }

  notePerson(userId: string, name: string): void {
    if (this.people.get(userId) === name) {
      return;
    }
    this.people.set(userId, name);
    if (this.on) {
      this.push({ kind: 'person', userId, name });
    }
  }

  forget(): void {
    this.pending.length = 0;
    this.started = false;
    if (this.on) {
      this.begin();
      for (const [docId, tracked] of this.docs) {
        this.pushBase(docId, tracked.doc);
      }
    }
  }

  async flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const lines = this.pending.splice(0);
    if (lines.length === 0) {
      await this.writing;
      return;
    }
    const write = this.writing.then(() => this.options.store.append(this.options.roomId, lines));
    this.writing = write.catch((error: unknown) => {
      this.options.onError?.(error);
    });
    await this.writing;
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stopApplied();
    for (const tracked of this.docs.values()) {
      tracked.stop();
    }
    this.docs.clear();
    await this.flush();
  }

  private begin(): void {
    if (!this.started) {
      this.started = true;
      this.push({
        kind: 'room',
        ts: this.now(),
        roomId: this.options.roomId,
        label: this.options.label,
      });
      for (const [userId, name] of this.people) {
        this.push({ kind: 'person', userId, name });
      }
      for (const [fileId, path] of this.paths) {
        this.push({ kind: 'file', ts: this.now(), fileId, path });
      }
    }
  }

  private meet(userId: string): void {
    if (!this.people.has(userId)) {
      const name = this.options.nameOf?.(userId) ?? null;
      if (name !== null) {
        this.notePerson(userId, name);
      }
    }
  }

  private pushBase(docId: string, doc: Y.Doc): void {
    this.push({ kind: 'base', ts: this.now(), docId, update: Y.encodeStateAsUpdate(doc) });
  }

  private push(record: HistoryRecord): void {
    if (this.disposed) {
      return;
    }
    this.pending.push(encodeHistoryRecord(record));
    this.timer ??= setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.options.flushMs ?? HISTORY_FLUSH_MS);
  }
}
