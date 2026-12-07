import { LOCAL_ORIGIN, timerScheduler, type Cancel, type Scheduler } from '@coedit/core';
import * as Y from 'yjs';

export const OFFLINE_SAVE_DELAY_MS = 500;
export const OFFLINE_CLEAR_DELAY_MS = 10_000;

export interface PendingStore {
  readonly read: (roomId: string, fileId: string) => Promise<Uint8Array | null>;
  readonly write: (roomId: string, fileId: string, bytes: Uint8Array) => Promise<void>;
  readonly clear: (roomId: string) => Promise<void>;
}

export interface OfflineEditsOptions {
  readonly saveDelayMs?: number;
  readonly clearDelayMs?: number;
  readonly scheduler?: Scheduler;
}

export class OfflineEdits {
  private readonly docs = new Map<string, Y.Doc>();
  private readonly stops = new Map<string, () => void>();
  private readonly dirty = new Set<string>();
  private readonly scheduler: Scheduler;
  private offline = false;
  private cancelSave: Cancel | null = null;
  private cancelClear: Cancel | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: PendingStore,
    private readonly roomId: string,
    private readonly options: OfflineEditsOptions = {},
  ) {
    this.scheduler = options.scheduler ?? timerScheduler;
  }

  get isOffline(): boolean {
    return this.offline;
  }

  async restore(fileId: string, doc: Y.Doc): Promise<boolean> {
    const bytes = await this.store.read(this.roomId, fileId).catch(() => null);
    if (bytes === null) {
      return false;
    }
    try {
      Y.applyUpdate(doc, bytes, LOCAL_ORIGIN);
      return true;
    } catch {
      return false;
    }
  }

  track(fileId: string, doc: Y.Doc): void {
    this.untrack(fileId);
    const onUpdate = (): void => {
      if (this.offline) {
        this.dirty.add(fileId);
        this.scheduleSave();
      }
    };
    doc.on('update', onUpdate);
    this.docs.set(fileId, doc);
    this.stops.set(fileId, () => {
      doc.off('update', onUpdate);
    });
  }

  untrack(fileId: string): void {
    this.stops.get(fileId)?.();
    this.stops.delete(fileId);
    this.docs.delete(fileId);
    this.dirty.delete(fileId);
  }

  setOffline(offline: boolean): void {
    if (this.offline === offline) {
      return;
    }
    this.offline = offline;
    this.cancelClear?.();
    this.cancelClear = null;
    if (offline) {
      for (const fileId of this.docs.keys()) {
        this.dirty.add(fileId);
      }
      void this.saveNow();
      return;
    }
    this.cancelSave?.();
    this.cancelSave = null;
    this.dirty.clear();
    this.cancelClear = this.scheduler.schedule(() => {
      this.cancelClear = null;
      void this.discard();
    }, this.options.clearDelayMs ?? OFFLINE_CLEAR_DELAY_MS);
  }

  async saveNow(): Promise<void> {
    this.cancelSave?.();
    this.cancelSave = null;
    const fileIds = [...this.dirty];
    this.dirty.clear();
    const snapshots = fileIds.flatMap((fileId) => {
      const doc = this.docs.get(fileId);
      return doc === undefined ? [] : [[fileId, Y.encodeStateAsUpdate(doc)] as const];
    });
    this.writing = this.writing.then(async () => {
      for (const [fileId, bytes] of snapshots) {
        await this.store.write(this.roomId, fileId, bytes).catch(() => undefined);
      }
    });
    await this.writing;
  }

  async discard(): Promise<void> {
    this.cancelSave?.();
    this.cancelSave = null;
    this.dirty.clear();
    await this.writing;
    await this.store.clear(this.roomId).catch(() => undefined);
  }

  dispose(): void {
    this.cancelSave?.();
    this.cancelClear?.();
    for (const fileId of [...this.stops.keys()]) {
      this.untrack(fileId);
    }
  }

  private scheduleSave(): void {
    this.cancelSave ??= this.scheduler.schedule(() => {
      this.cancelSave = null;
      void this.saveNow();
    }, this.options.saveDelayMs ?? OFFLINE_SAVE_DELAY_MS);
  }
}
