import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { OfflineEdits, type PendingStore } from '../../src/guest/offlineEdits.js';
import { ManualScheduler } from './support/manualScheduler.js';

class MemoryStore implements PendingStore {
  readonly rooms = new Map<string, Map<string, Uint8Array>>();
  failWrites = false;

  read = (roomId: string, fileId: string): Promise<Uint8Array | null> =>
    Promise.resolve(this.rooms.get(roomId)?.get(fileId) ?? null);

  write = (roomId: string, fileId: string, bytes: Uint8Array): Promise<void> => {
    if (this.failWrites) {
      return Promise.reject(new Error('disk full'));
    }
    const room = this.rooms.get(roomId) ?? new Map<string, Uint8Array>();
    room.set(fileId, bytes);
    this.rooms.set(roomId, room);
    return Promise.resolve();
  };

  clear = (roomId: string): Promise<void> => {
    this.rooms.delete(roomId);
    return Promise.resolve();
  };
}

function textDoc(content: string): Y.Doc {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, content);
  return doc;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('OfflineEdits', () => {
  it('stores nothing while online', async () => {
    const store = new MemoryStore();
    const edits = new OfflineEdits(store, 'room', { scheduler: new ManualScheduler() });
    const doc = textDoc('a');
    edits.track('f1', doc);
    doc.getText('content').insert(1, 'b');
    await settle();
    expect(store.rooms.size).toBe(0);
  });

  it('stores every tracked doc when going offline and later edits after a delay', async () => {
    const store = new MemoryStore();
    const scheduler = new ManualScheduler();
    const edits = new OfflineEdits(store, 'room', { scheduler, saveDelayMs: 100 });
    const doc = textDoc('hello');
    edits.track('f1', doc);
    edits.setOffline(true);
    await settle();
    expect(edits.isOffline).toBe(true);
    const restored = new Y.Doc();
    expect(await new OfflineEdits(store, 'room').restore('f1', restored)).toBe(true);
    expect(restored.getText('content').toJSON()).toBe('hello');
    doc.getText('content').insert(5, ' world');
    doc.getText('content').insert(11, '!');
    expect(scheduler.pending).toBe(1);
    scheduler.advance(100);
    await settle();
    const later = new Y.Doc();
    await new OfflineEdits(store, 'room').restore('f1', later);
    expect(later.getText('content').toJSON()).toBe('hello world!');
  });

  it('clears the room a while after coming back online', async () => {
    const store = new MemoryStore();
    const scheduler = new ManualScheduler();
    const edits = new OfflineEdits(store, 'room', { scheduler, clearDelayMs: 1000 });
    edits.track('f1', textDoc('x'));
    edits.setOffline(true);
    await settle();
    edits.setOffline(false);
    edits.setOffline(false);
    scheduler.advance(999);
    await settle();
    expect(store.rooms.has('room')).toBe(true);
    scheduler.advance(1);
    await settle();
    expect(store.rooms.has('room')).toBe(false);
  });

  it('keeps stored edits when the link drops again before they are cleared', async () => {
    const store = new MemoryStore();
    const scheduler = new ManualScheduler();
    const edits = new OfflineEdits(store, 'room', { scheduler, clearDelayMs: 1000 });
    edits.track('f1', textDoc('x'));
    edits.setOffline(true);
    edits.setOffline(false);
    edits.setOffline(true);
    scheduler.advance(5000);
    await settle();
    expect(store.rooms.get('room')?.has('f1')).toBe(true);
  });

  it('ignores missing, unreadable and failed records', async () => {
    const store = new MemoryStore();
    const edits = new OfflineEdits(store, 'room', { scheduler: new ManualScheduler() });
    expect(await edits.restore('missing', new Y.Doc())).toBe(false);
    store.rooms.set('room', new Map([['bad', new Uint8Array([255, 1, 2])]]));
    expect(await edits.restore('bad', new Y.Doc())).toBe(false);
    store.failWrites = true;
    edits.track('f1', textDoc('x'));
    edits.setOffline(true);
    await expect(edits.saveNow()).resolves.toBeUndefined();
  });

  it('stops tracking untracked and disposed docs', async () => {
    const store = new MemoryStore();
    const scheduler = new ManualScheduler();
    const edits = new OfflineEdits(store, 'room', { scheduler });
    const first = textDoc('a');
    const second = textDoc('b');
    edits.track('f1', first);
    edits.track('f2', second);
    edits.untrack('f1');
    edits.setOffline(true);
    await settle();
    expect([...(store.rooms.get('room')?.keys() ?? [])]).toEqual(['f2']);
    edits.dispose();
    second.getText('content').insert(0, 'z');
    expect(scheduler.pending).toBe(0);
    await edits.discard();
    expect(store.rooms.size).toBe(0);
  });
});
