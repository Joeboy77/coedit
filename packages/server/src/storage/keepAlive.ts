import { decodeEnvelope, isStoredType, NONCE_BYTES } from '@coedit/protocol';
import type { Logger } from '../logger.js';
import type { RoomDirectory } from '../rooms/roomDirectory.js';
import type { KeepAliveStore, StoredDoc } from './keepAliveStore.js';

export const TOUCH_INTERVAL_MS = 60_000;
export const DAY_MS = 24 * 60 * 60_000;

export interface KeepAliveOptions {
  readonly store: KeepAliveStore;
  readonly directory: RoomDirectory;
  readonly logger: Logger;
  readonly maxRoomBytes: number;
  readonly retentionMs: number;
  readonly now?: () => number;
}

export type SnapshotResult = 'stored' | 'invalid' | 'unavailable';

export function isStorableEnvelope(
  bytes: Uint8Array,
  roomId: string,
  docId: string,
  sender: string,
): boolean {
  const decoded = decodeEnvelope(bytes);
  return (
    decoded.ok &&
    isStoredType(decoded.envelope.type) &&
    decoded.envelope.roomId === roomId &&
    decoded.envelope.docId === docId &&
    decoded.envelope.from === sender &&
    decoded.envelope.nonce.length === NONCE_BYTES
  );
}

export class KeepAlive {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly sizes = new Map<string, number>();
  private readonly touched = new Map<string, number>();
  private readonly full = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly options: KeepAliveOptions) {
    this.now = options.now ?? Date.now;
  }

  get kind(): KeepAliveStore['kind'] {
    return this.options.store.kind;
  }

  async restore(): Promise<number> {
    let restored = 0;
    for (const room of await this.options.store.loadRooms()) {
      if (this.options.directory.restore(room)) {
        restored += 1;
      }
    }
    return restored;
  }

  enable(roomId: string): Promise<void> {
    if (!this.options.directory.setKeepAlive(roomId, true)) {
      return Promise.resolve();
    }
    return this.persist(roomId);
  }

  disable(roomId: string): Promise<void> {
    this.options.directory.setKeepAlive(roomId, false);
    return this.forget(roomId);
  }

  forget(roomId: string): Promise<void> {
    this.sizes.delete(roomId);
    this.touched.delete(roomId);
    this.full.delete(roomId);
    return this.enqueue(roomId, () => this.options.store.deleteRoom(roomId));
  }

  persist(roomId: string): Promise<void> {
    return this.enqueue(roomId, async () => {
      const saved = this.options.directory.save(roomId);
      if (saved !== null && this.options.directory.isKeepAlive(roomId)) {
        await this.options.store.saveRoom({ ...saved, lastActiveAt: this.now() });
        this.touched.set(roomId, this.now());
      }
    });
  }

  touch(roomId: string): void {
    if (!this.options.directory.isKeepAlive(roomId)) {
      return;
    }
    const now = this.now();
    if (now - (this.touched.get(roomId) ?? 0) < TOUCH_INTERVAL_MS) {
      return;
    }
    this.touched.set(roomId, now);
    void this.enqueue(roomId, () => this.options.store.touchRoom(roomId, now));
  }

  record(roomId: string, docId: string, sender: string, envelope: Uint8Array): void {
    if (!this.options.directory.isKeepAlive(roomId)) {
      return;
    }
    this.touch(roomId);
    void this.enqueue(roomId, async () => {
      const size = await this.sizeOf(roomId);
      if (size + envelope.byteLength > this.options.maxRoomBytes) {
        if (!this.full.has(roomId)) {
          this.full.add(roomId);
          this.options.logger.warn('keep_alive_room_full', { roomId, bytes: size });
        }
        return;
      }
      await this.options.store.appendUpdate(roomId, docId, {
        ciphertext: envelope,
        sender,
        ts: this.now(),
      });
      this.sizes.set(roomId, size + envelope.byteLength);
    });
  }

  read(roomId: string, docId: string): Promise<StoredDoc | null> {
    if (!this.options.directory.isKeepAlive(roomId)) {
      return Promise.resolve(null);
    }
    return this.enqueue(roomId, () => this.options.store.readDoc(roomId, docId));
  }

  snapshot(
    roomId: string,
    docId: string,
    sender: string,
    coversSeq: number,
    envelope: Uint8Array,
  ): Promise<SnapshotResult> {
    if (!this.options.directory.isKeepAlive(roomId)) {
      return Promise.resolve('unavailable');
    }
    if (!isStorableEnvelope(envelope, roomId, docId, sender)) {
      return Promise.resolve('invalid');
    }
    return this.enqueue(roomId, async () => {
      await this.options.store.putSnapshot(roomId, docId, envelope, coversSeq);
      this.sizes.set(roomId, await this.options.store.roomBytes(roomId));
      if ((this.sizes.get(roomId) ?? 0) <= this.options.maxRoomBytes) {
        this.full.delete(roomId);
      }
      return 'stored' as const;
    });
  }

  async expire(): Promise<string[]> {
    const removed = await this.options.store.expireRooms(this.now() - this.options.retentionMs);
    for (const roomId of removed) {
      this.sizes.delete(roomId);
      this.touched.delete(roomId);
      this.full.delete(roomId);
    }
    return removed;
  }

  async idle(): Promise<void> {
    while (this.queues.size > 0) {
      await Promise.allSettled([...this.queues.values()]);
    }
  }

  close(): Promise<void> {
    return this.idle().then(() => this.options.store.close());
  }

  private async sizeOf(roomId: string): Promise<number> {
    const known = this.sizes.get(roomId);
    if (known !== undefined) {
      return known;
    }
    const size = await this.options.store.roomBytes(roomId);
    this.sizes.set(roomId, size);
    return size;
  }

  private enqueue<T>(roomId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(roomId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.then(
      () => undefined,
      (error: unknown) => {
        this.options.logger.error('keep_alive_store_failed', {
          roomId,
          error: error instanceof Error ? error.name : 'unknown',
        });
      },
    );
    this.queues.set(roomId, settled);
    void settled.then(() => {
      if (this.queues.get(roomId) === settled) {
        this.queues.delete(roomId);
      }
    });
    return next;
  }
}
