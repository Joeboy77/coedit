import { fromBase64Url, toBase64Url, type ControlBody } from '@coedit/protocol';
import * as Y from 'yjs';
import { Emitter, type Unsubscribe } from './emitter.js';
import { REMOTE_ORIGIN } from './origins.js';
import type { RoomClient } from './roomClient.js';
import { timerScheduler, type Cancel, type Scheduler } from './scheduler.js';

export const STORE_READ_TIMEOUT_MS = 15_000;
export const COMPACT_AFTER_UPDATES = 200;
export const COMPACT_INTERVAL_MS = 5 * 60_000;

export interface StoredState {
  readonly available: boolean;
  readonly updates: readonly Uint8Array[];
  readonly coversSeq: number;
  readonly unreadable: number;
  readonly loggedUpdates: number;
  readonly senders: readonly string[];
}

export class StoreReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreReadError';
  }
}

interface PendingRead {
  readonly updates: Uint8Array[];
  coversSeq: number;
  unreadable: number;
  loggedUpdates: number;
  readonly senders: Set<string>;
  readonly resolve: (state: StoredState) => void;
  readonly reject: (error: Error) => void;
  readonly cancel: Cancel;
}

export type StoreClient = Pick<
  RoomClient,
  'onStoredDoc' | 'sendControl' | 'sealStored' | 'openStored' | 'isOpen'
>;

export interface StoredDocsOptions {
  readonly scheduler?: Scheduler;
  readonly readTimeoutMs?: number;
}

export class StoredDocs {
  private readonly reads = new Map<string, PendingRead[]>();
  private readonly stop: Unsubscribe;
  private readonly scheduler: Scheduler;

  constructor(
    private readonly client: StoreClient,
    private readonly options: StoredDocsOptions = {},
  ) {
    this.scheduler = options.scheduler ?? timerScheduler;
    this.stop = client.onStoredDoc.on((body) => {
      this.receive(body);
    });
  }

  read(docId: string): Promise<StoredState> {
    if (!this.client.isOpen) {
      return Promise.reject(new StoreReadError('Not connected.'));
    }
    return new Promise<StoredState>((resolve, reject) => {
      const queue = this.reads.get(docId) ?? [];
      const pending: PendingRead = {
        updates: [],
        coversSeq: 0,
        unreadable: 0,
        loggedUpdates: 0,
        senders: new Set(),
        resolve,
        reject,
        cancel: this.scheduler.schedule(() => {
          this.remove(docId, pending);
          reject(new StoreReadError('The relay did not answer in time.'));
        }, this.options.readTimeoutMs ?? STORE_READ_TIMEOUT_MS),
      };
      queue.push(pending);
      this.reads.set(docId, queue);
      this.client.sendControl('store-read', { docId });
    });
  }

  async load(docId: string, doc: Y.Doc): Promise<StoredState> {
    const state = await this.read(docId);
    applyStored(doc, state);
    return state;
  }

  async compact(docId: string, doc: Y.Doc): Promise<boolean> {
    const state = await this.read(docId);
    if (!state.available) {
      return false;
    }
    applyStored(doc, state);
    const envelope = this.client.sealStored(docId, Y.encodeStateAsUpdate(doc));
    this.client.sendControl('store-snapshot', {
      docId,
      coversSeq: state.coversSeq,
      envelope: toBase64Url(envelope),
    });
    return true;
  }

  dispose(): void {
    this.stop();
    for (const [docId, queue] of this.reads) {
      for (const pending of queue) {
        pending.cancel();
        pending.reject(new StoreReadError(`Stopped reading ${docId}.`));
      }
    }
    this.reads.clear();
  }

  private receive(body: ControlBody<'store-doc'>): void {
    const pending = this.reads.get(body.docId)?.[0];
    if (pending === undefined) {
      return;
    }
    const add = (envelope: string, seq: number, logged: boolean): void => {
      const bytes = fromBase64Url(envelope);
      const opened = bytes === null ? null : this.client.openStored(bytes, body.docId);
      if (opened === null) {
        pending.unreadable += 1;
      } else {
        pending.updates.push(opened.payload);
        if (logged) {
          pending.loggedUpdates += 1;
          pending.senders.add(opened.from);
        }
      }
      pending.coversSeq = Math.max(pending.coversSeq, seq);
    };
    if (body.snapshot !== null) {
      add(body.snapshot, body.snapshotSeq, false);
    }
    for (const update of body.updates) {
      add(update.envelope, update.seq, true);
    }
    if (!body.done) {
      return;
    }
    this.remove(body.docId, pending);
    pending.cancel();
    pending.resolve({
      available: body.available,
      updates: pending.updates,
      coversSeq: Math.max(pending.coversSeq, body.snapshotSeq),
      unreadable: pending.unreadable,
      loggedUpdates: pending.loggedUpdates,
      senders: [...pending.senders],
    });
  }

  private remove(docId: string, pending: PendingRead): void {
    const queue = (this.reads.get(docId) ?? []).filter((candidate) => candidate !== pending);
    if (queue.length === 0) {
      this.reads.delete(docId);
    } else {
      this.reads.set(docId, queue);
    }
  }
}

export function applyStored(doc: Y.Doc, state: StoredState): void {
  if (state.updates.length === 0) {
    return;
  }
  let merged: Uint8Array;
  try {
    merged = Y.mergeUpdates([...state.updates]);
  } catch {
    for (const update of state.updates) {
      try {
        Y.applyUpdate(doc, update, REMOTE_ORIGIN);
      } catch {
        continue;
      }
    }
    return;
  }
  Y.applyUpdate(doc, merged, REMOTE_ORIGIN);
}

export interface CompactorOptions {
  readonly afterUpdates?: number;
  readonly intervalMs?: number;
  readonly scheduler?: Scheduler;
}

export class Compactor {
  readonly onError = new Emitter<string>();
  private readonly counts = new Map<string, number>();
  private readonly stops = new Map<string, () => void>();
  private readonly docs = new Map<string, Y.Doc>();
  private readonly running = new Set<string>();
  private readonly scheduler: Scheduler;
  private cancelTick: Cancel | null = null;
  private enabled = false;

  constructor(
    private readonly stored: Pick<StoredDocs, 'compact'>,
    private readonly options: CompactorOptions = {},
  ) {
    this.scheduler = options.scheduler ?? timerScheduler;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  track(docId: string, doc: Y.Doc): void {
    this.untrack(docId);
    const onUpdate = (): void => {
      const count = (this.counts.get(docId) ?? 0) + 1;
      this.counts.set(docId, count);
      if (count >= (this.options.afterUpdates ?? COMPACT_AFTER_UPDATES)) {
        void this.compact(docId);
      }
    };
    doc.on('update', onUpdate);
    this.docs.set(docId, doc);
    this.stops.set(docId, () => {
      doc.off('update', onUpdate);
    });
  }

  untrack(docId: string): void {
    this.stops.get(docId)?.();
    this.stops.delete(docId);
    this.docs.delete(docId);
    this.counts.delete(docId);
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) {
      return;
    }
    this.enabled = enabled;
    this.cancelTick?.();
    this.cancelTick = null;
    if (enabled) {
      this.tick();
    }
  }

  async compactAll(): Promise<void> {
    await Promise.all([...this.docs.keys()].map((docId) => this.compact(docId)));
  }

  async compact(docId: string): Promise<void> {
    const doc = this.docs.get(docId);
    if (!this.enabled || doc === undefined || this.running.has(docId)) {
      return;
    }
    this.running.add(docId);
    this.counts.set(docId, 0);
    try {
      await this.stored.compact(docId, doc);
    } catch {
      this.onError.emit(docId);
    } finally {
      this.running.delete(docId);
    }
  }

  dispose(): void {
    this.cancelTick?.();
    this.cancelTick = null;
    this.enabled = false;
    for (const docId of [...this.stops.keys()]) {
      this.untrack(docId);
    }
    this.onError.clear();
  }

  private tick(): void {
    this.cancelTick = this.scheduler.schedule(() => {
      this.cancelTick = null;
      for (const [docId, count] of this.counts) {
        if (count > 0) {
          void this.compact(docId);
        }
      }
      this.tick();
    }, this.options.intervalMs ?? COMPACT_INTERVAL_MS);
  }
}
