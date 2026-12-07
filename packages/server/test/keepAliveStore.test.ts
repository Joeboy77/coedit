import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { KeepAliveStore } from '../src/storage/keepAliveStore.js';
import { openKeepAliveStore } from '../src/storage/openStore.js';
import { dropPostgresTables, openPostgresStore, tableNames } from '../src/storage/postgresStore.js';
import { openSqliteStore } from '../src/storage/sqliteStore.js';

interface Backend {
  readonly name: string;
  readonly open: () => Promise<{ store: KeepAliveStore; cleanup: () => Promise<void> }>;
}

const postgresUrl = process.env['COEDIT_TEST_DATABASE_URL'];

const backends: Backend[] = [
  {
    name: 'sqlite',
    open: () =>
      Promise.resolve({ store: openSqliteStore(':memory:'), cleanup: () => Promise.resolve() }),
  },
];

if (postgresUrl !== undefined && postgresUrl !== '') {
  backends.push({
    name: 'postgres',
    open: async () => {
      const prefix = `coedit_test_${randomBytes(6).toString('hex')}_`;
      const store = await openPostgresStore(postgresUrl, prefix);
      return {
        store,
        cleanup: () => dropPostgresTables(postgresUrl, prefix),
      };
    },
  });
}

const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);

function room(roomId: string, lastActiveAt = 1_000): Parameters<KeepAliveStore['saveRoom']>[0] {
  return { roomId, hostUserId: 'host-1', state: '{"members":{}}', lastActiveAt };
}

describe.each(backends)('keep-alive store on $name', (backend) => {
  let store: KeepAliveStore;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ store, cleanup } = await backend.open());
  });

  afterEach(async () => {
    await store.close();
    await cleanup();
  });

  it('saves, updates and loads rooms', async () => {
    await store.saveRoom(room('r1'));
    await store.saveRoom({
      ...room('r1'),
      state: '{"members":{"g":"editor"}}',
      lastActiveAt: 2_000,
    });
    await store.saveRoom(room('r2'));
    const rooms = await store.loadRooms();
    expect(rooms.map((stored) => stored.roomId)).toEqual(['r1', 'r2']);
    expect(rooms[0]).toEqual({
      roomId: 'r1',
      hostUserId: 'host-1',
      state: '{"members":{"g":"editor"}}',
      lastActiveAt: 2_000,
    });
  });

  it('refuses updates and snapshots for rooms it does not keep', async () => {
    await expect(
      store.appendUpdate('missing', 'd', { ciphertext: bytes(1), sender: 'u', ts: 1 }),
    ).rejects.toThrow();
    await expect(store.putSnapshot('missing', 'd', bytes(1), 1)).rejects.toThrow();
  });

  it('appends updates in order and reads them back exactly', async () => {
    await store.saveRoom(room('r1'));
    const first = await store.appendUpdate('r1', 'doc', {
      ciphertext: bytes(1, 2),
      sender: 'a',
      ts: 10,
    });
    const second = await store.appendUpdate('r1', 'doc', {
      ciphertext: bytes(3),
      sender: 'b',
      ts: 11,
    });
    await store.appendUpdate('r1', 'other', { ciphertext: bytes(9), sender: 'a', ts: 12 });
    expect(second).toBeGreaterThan(first);
    const doc = await store.readDoc('r1', 'doc');
    expect(doc.snapshot).toBeNull();
    expect(doc.snapshotSeq).toBe(0);
    expect(doc.updates).toEqual([
      { seq: first, ciphertext: bytes(1, 2), sender: 'a', ts: 10 },
      { seq: second, ciphertext: bytes(3), sender: 'b', ts: 11 },
    ]);
    expect(await store.docIds('r1')).toEqual(['doc', 'other']);
  });

  it('compacts updates covered by a snapshot and keeps later ones', async () => {
    await store.saveRoom(room('r1'));
    const covered = await store.appendUpdate('r1', 'doc', {
      ciphertext: bytes(1),
      sender: 'a',
      ts: 1,
    });
    const later = await store.appendUpdate('r1', 'doc', {
      ciphertext: bytes(2),
      sender: 'a',
      ts: 2,
    });
    await store.putSnapshot('r1', 'doc', bytes(7, 7, 7), covered);
    const doc = await store.readDoc('r1', 'doc');
    expect(doc.snapshot).toEqual(bytes(7, 7, 7));
    expect(doc.snapshotSeq).toBe(covered);
    expect(doc.updates.map((update) => update.seq)).toEqual([later]);
    expect(await store.roomBytes('r1')).toBe(4);
  });

  it('never lets an older snapshot replace a newer one', async () => {
    await store.saveRoom(room('r1'));
    const one = await store.appendUpdate('r1', 'doc', { ciphertext: bytes(1), sender: 'a', ts: 1 });
    const two = await store.appendUpdate('r1', 'doc', { ciphertext: bytes(2), sender: 'a', ts: 2 });
    await store.putSnapshot('r1', 'doc', bytes(20), two);
    await store.putSnapshot('r1', 'doc', bytes(10), one);
    const doc = await store.readDoc('r1', 'doc');
    expect(doc.snapshot).toEqual(bytes(20));
    expect(doc.snapshotSeq).toBe(two);
    expect(doc.updates).toEqual([]);
  });

  it('deletes everything stored for a room', async () => {
    await store.saveRoom(room('r1'));
    await store.saveRoom(room('r2'));
    const seq = await store.appendUpdate('r1', 'doc', { ciphertext: bytes(1), sender: 'a', ts: 1 });
    await store.putSnapshot('r1', 'doc', bytes(5), seq);
    await store.appendUpdate('r1', 'doc', { ciphertext: bytes(2), sender: 'a', ts: 2 });
    await store.appendUpdate('r2', 'doc', { ciphertext: bytes(3), sender: 'a', ts: 3 });
    await store.deleteRoom('r1');
    expect((await store.loadRooms()).map((stored) => stored.roomId)).toEqual(['r2']);
    expect(await store.readDoc('r1', 'doc')).toEqual({
      snapshot: null,
      snapshotSeq: 0,
      updates: [],
    });
    expect(await store.docIds('r1')).toEqual([]);
    expect(await store.roomBytes('r1')).toBe(0);
    expect((await store.readDoc('r2', 'doc')).updates).toHaveLength(1);
  });

  it('expires only rooms inactive since the cutoff, and touching keeps a room', async () => {
    await store.saveRoom(room('old', 100));
    await store.saveRoom(room('touched', 100));
    await store.saveRoom(room('fresh', 5_000));
    await store.appendUpdate('old', 'doc', { ciphertext: bytes(1), sender: 'a', ts: 1 });
    await store.touchRoom('touched', 4_000);
    await store.touchRoom('fresh', 10);
    expect(await store.expireRooms(1_000)).toEqual(['old']);
    expect((await store.loadRooms()).map((stored) => stored.roomId)).toEqual(['fresh', 'touched']);
    expect(await store.roomBytes('old')).toBe(0);
    const fresh = (await store.loadRooms()).find((stored) => stored.roomId === 'fresh');
    expect(fresh?.lastActiveAt).toBe(5_000);
  });
});

describe('opening a store', () => {
  it('uses SQLite on disk when no database URL is given', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'coedit-store-')), 'nested', 'keep.sqlite');
    const store = await openKeepAliveStore({ dbPath });
    expect(store.kind).toBe('sqlite');
    await store.saveRoom(room('persisted'));
    await store.close();
    const reopened = await openKeepAliveStore({ dbPath });
    expect((await reopened.loadRooms()).map((stored) => stored.roomId)).toEqual(['persisted']);
    await reopened.close();
  });

  it('accepts only safe table prefixes', () => {
    expect(tableNames('coedit_').rooms).toBe('coedit_rooms');
    expect(() => tableNames('x; DROP TABLE y')).toThrow();
    expect(() => tableNames('Upper_')).toThrow();
  });
});
