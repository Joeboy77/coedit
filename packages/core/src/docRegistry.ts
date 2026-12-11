import * as Y from 'yjs';
import { Emitter } from './emitter.js';
import { REMOTE_ORIGIN } from './origins.js';
import type { ReceivedMessage } from './roomClient.js';
import { timerScheduler, type Cancel, type Scheduler } from './scheduler.js';

export const DEFAULT_BATCH_DELAY_MS = 40;

export type SyncMessageType = 'sync-step1' | 'sync-step2' | 'doc-update';

export interface SyncTransport {
  send(type: SyncMessageType, docId: string, payload: Uint8Array, to?: string): void;
}

export interface DocRegistryOptions {
  readonly scheduler?: Scheduler;
  readonly batchDelayMs?: number;
}

interface Entry {
  readonly doc: Y.Doc;
  readonly pending: Uint8Array[];
  readonly detach: () => void;
  synced: boolean;
}

export interface AppliedUpdate {
  readonly docId: string;
  readonly from: string;
  readonly update: Uint8Array;
}

export class DocRegistry {
  readonly onSynced = new Emitter<string>();
  readonly onApplied = new Emitter<AppliedUpdate>();

  private readonly entries = new Map<string, Entry>();
  private readonly scheduler: Scheduler;
  private readonly batchDelayMs: number;
  private cancelFlush: Cancel | null = null;
  private invalidCount = 0;

  constructor(
    private readonly transport: SyncTransport,
    options: DocRegistryOptions = {},
  ) {
    this.scheduler = options.scheduler ?? timerScheduler;
    this.batchDelayMs = options.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS;
  }

  get invalidMessages(): number {
    return this.invalidCount;
  }

  get(docId: string): Y.Doc | undefined {
    return this.entries.get(docId)?.doc;
  }

  isSynced(docId: string): boolean {
    return this.entries.get(docId)?.synced ?? false;
  }

  whenSynced(docId: string): Promise<void> {
    if (this.isSynced(docId)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const unsubscribe = this.onSynced.on((syncedId) => {
        if (syncedId === docId) {
          unsubscribe();
          resolve();
        }
      });
    });
  }

  register(docId: string, doc: Y.Doc): void {
    if (this.entries.has(docId)) {
      throw new Error(`Document ${docId} is already registered.`);
    }
    const pending: Uint8Array[] = [];
    const onUpdate = (update: Uint8Array, origin: unknown): void => {
      if (origin === REMOTE_ORIGIN) {
        return;
      }
      pending.push(update);
      this.scheduleFlush();
    };
    doc.on('update', onUpdate);
    this.entries.set(docId, {
      doc,
      pending,
      synced: false,
      detach: () => {
        doc.off('update', onUpdate);
      },
    });
    this.transport.send('sync-step1', docId, Y.encodeStateVector(doc));
  }

  resync(): void {
    for (const [docId, entry] of this.entries) {
      this.transport.send('sync-step1', docId, Y.encodeStateVector(entry.doc));
    }
  }

  unregister(docId: string): void {
    const entry = this.entries.get(docId);
    if (entry === undefined) {
      return;
    }
    this.flushEntry(docId, entry);
    entry.detach();
    this.entries.delete(docId);
  }

  handleMessage(message: ReceivedMessage): void {
    const entry = this.entries.get(message.docId);
    if (entry === undefined) {
      return;
    }
    switch (message.type) {
      case 'sync-step1':
        this.answerStep1(message, entry);
        return;
      case 'sync-step2': {
        const applied = this.applyRemote(entry, message.payload);
        if (applied) {
          this.onApplied.emit({
            docId: message.docId,
            from: message.from,
            update: message.payload,
          });
        }
        if (applied && !entry.synced) {
          entry.synced = true;
          this.onSynced.emit(message.docId);
        }
        return;
      }
      case 'doc-update':
        if (this.applyRemote(entry, message.payload)) {
          this.onApplied.emit({
            docId: message.docId,
            from: message.from,
            update: message.payload,
          });
        }
        return;
      case 'awareness':
      case 'doc-open':
      case 'blob-read':
      case 'blob-data':
      case 'save':
      case 'fs-op':
      case 'fs-result':
      case 'run-start':
      case 'run-stop':
      case 'run-output':
      case 'run-state':
      case 'follow-me':
      case 'comment-op':
      case 'comment-result':
      case 'history-request':
      case 'history-data':
      case 'changes-request':
      case 'changes-data':
      case 'lock-op':
      case 'lock-result':
      case 'suggest-op':
      case 'suggest-result':
      case 'debug-op':
      case 'debug-result':
      case 'debug-output':
      case 'ai-ask':
      case 'ai-file':
      case 'hand':
      case 'copy-sync':
      case 'copy-update':
      case 'cell-run':
      case 'ai-result':
      case 'terminal-input':
      case 'terminal-output':
      case 'port-open':
      case 'port-data':
      case 'port-close':
        return;
    }
  }

  flush(): void {
    this.cancelFlush?.();
    this.cancelFlush = null;
    for (const [docId, entry] of this.entries) {
      this.flushEntry(docId, entry);
    }
  }

  dispose(): void {
    this.cancelFlush?.();
    this.cancelFlush = null;
    for (const entry of this.entries.values()) {
      entry.detach();
    }
    this.entries.clear();
    this.onSynced.clear();
  }

  private answerStep1(message: ReceivedMessage, entry: Entry): void {
    let update: Uint8Array;
    try {
      update = Y.encodeStateAsUpdate(entry.doc, message.payload);
    } catch {
      this.invalidCount += 1;
      return;
    }
    this.transport.send('sync-step2', message.docId, update, message.from);
    if (!message.directed) {
      this.transport.send(
        'sync-step1',
        message.docId,
        Y.encodeStateVector(entry.doc),
        message.from,
      );
    }
  }

  private applyRemote(entry: Entry, update: Uint8Array): boolean {
    try {
      Y.applyUpdate(entry.doc, update, REMOTE_ORIGIN);
      return true;
    } catch {
      this.invalidCount += 1;
      return false;
    }
  }

  private scheduleFlush(): void {
    this.cancelFlush ??= this.scheduler.schedule(() => {
      this.cancelFlush = null;
      this.flush();
    }, this.batchDelayMs);
  }

  private flushEntry(docId: string, entry: Entry): void {
    if (entry.pending.length === 0) {
      return;
    }
    const update = Y.mergeUpdates(entry.pending.splice(0));
    this.transport.send('doc-update', docId, update);
  }
}
