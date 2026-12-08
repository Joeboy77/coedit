import {
  CLOSE_CODES,
  decodeControlBody,
  fromBase64Url,
  toBase64Url,
  type ControlBody,
} from '@coedit/protocol';
import { describe, expect, it } from 'vitest';
import { RoomDirectory } from '../src/rooms/roomDirectory.js';
import { isStorableEnvelope, KeepAlive } from '../src/storage/keepAlive.js';
import { openSqliteStore } from '../src/storage/sqliteStore.js';
import { createLogger } from '../src/logger.js';
import { controlFrame, dataFrame } from './support/frames.js';
import { routerFixture, type Client, type FakePeer } from './support/routerFixture.js';

async function keepAliveRoom(options: { maxRoomBytes?: number; maxMessageBytes?: number } = {}) {
  const fixture = await routerFixture({ keepAlive: options });
  const keepAlive = fixture.keepAlive;
  if (keepAlive === null) {
    throw new Error('keep-alive missing');
  }
  const { room, client: host } = fixture.host();
  const approve = (name: string, role: 'editor' | 'viewer' = 'editor'): Client => {
    const guest = fixture.invite(room, fixture.user(name));
    host.connection.receive(
      controlFrame(room.roomId, host.user.userId, 'join-decision', {
        userId: guest.user.userId,
        accept: true,
        role,
      }),
    );
    return guest;
  };
  await keepAlive.enable(room.roomId);
  fixture.router.keepAliveChanged(room.roomId);
  return { ...fixture, keepAlive, room, host, approve };
}

function storedDocs(peer: FakePeer): ControlBody<'store-doc'>[] {
  return peer
    .envelopes()
    .filter((envelope) => envelope.type === 'store-doc')
    .map((envelope) => decodeControlBody('store-doc', envelope.body))
    .filter((body): body is ControlBody<'store-doc'> => body !== null);
}

async function settle(keepAlive: KeepAlive | null): Promise<void> {
  await keepAlive?.idle();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await keepAlive?.idle();
}

describe('keep-alive rooms in the router', () => {
  it('stores document writes from editors and nothing else', async () => {
    const { room, host, approve, keepAlive, store } = await keepAliveRoom();
    const editor = approve('Ada');
    const viewer = approve('Grace', 'viewer');
    const update = dataFrame({ roomId: room.roomId, from: editor.user.userId, docId: 'doc1' });
    const step2 = dataFrame({
      roomId: room.roomId,
      from: host.user.userId,
      docId: 'doc1',
      type: 'sync-step2',
      to: editor.user.userId,
    });
    editor.connection.receive(update);
    host.connection.receive(step2);
    host.connection.receive(
      dataFrame({
        roomId: room.roomId,
        from: host.user.userId,
        docId: room.roomId,
        type: 'awareness',
      }),
    );
    viewer.connection.receive(
      dataFrame({ roomId: room.roomId, from: viewer.user.userId, docId: 'doc1' }),
    );
    await settle(keepAlive);

    const stored = await store?.readDoc(room.roomId, 'doc1');
    expect(stored?.updates.map((entry) => entry.ciphertext)).toEqual([update, step2]);
    expect(stored?.updates.map((entry) => entry.sender)).toEqual([
      editor.user.userId,
      host.user.userId,
    ]);
    expect(await store?.docIds(room.roomId)).toEqual(['doc1']);
  });

  it('stores nothing for rooms without keep-alive', async () => {
    const fixture = await routerFixture({ keepAlive: {} });
    const { room, client: host } = fixture.host();
    host.connection.receive(
      dataFrame({ roomId: room.roomId, from: host.user.userId, docId: 'doc1' }),
    );
    host.connection.receive(
      controlFrame(room.roomId, host.user.userId, 'store-read', { docId: 'doc1' }),
    );
    await settle(fixture.keepAlive);
    expect(await fixture.store?.loadRooms()).toEqual([]);
    expect(storedDocs(host.peer)).toEqual([
      { docId: 'doc1', available: false, snapshotSeq: 0, snapshot: null, updates: [], done: true },
    ]);
  });

  it('answers a store read with the exact stored envelopes', async () => {
    const { room, host, approve, keepAlive } = await keepAliveRoom();
    const guest = approve('Ada');
    const frames = [1, 2, 3].map(() =>
      dataFrame({ roomId: room.roomId, from: host.user.userId, docId: 'doc1' }),
    );
    for (const frame of frames) {
      host.connection.receive(frame);
    }
    await settle(keepAlive);
    guest.peer.clear();
    guest.connection.receive(
      controlFrame(room.roomId, guest.user.userId, 'store-read', { docId: 'doc1' }),
    );
    await settle(keepAlive);

    const [reply] = storedDocs(guest.peer);
    expect(reply?.available).toBe(true);
    expect(reply?.done).toBe(true);
    expect(reply?.snapshot).toBeNull();
    expect(reply?.updates.map((entry) => fromBase64Url(entry.envelope))).toEqual(frames);
  });

  it('splits a large store read into ordered chunks with the snapshot first', async () => {
    const { room, host, keepAlive } = await keepAliveRoom({ maxMessageBytes: 400 });
    const frames = Array.from({ length: 6 }, () =>
      dataFrame({ roomId: room.roomId, from: host.user.userId, docId: 'doc1' }),
    );
    for (const frame of frames) {
      host.connection.receive(frame);
    }
    await settle(keepAlive);
    host.peer.clear();
    host.connection.receive(
      controlFrame(room.roomId, host.user.userId, 'store-read', { docId: 'doc1' }),
    );
    await settle(keepAlive);

    const replies = storedDocs(host.peer);
    expect(replies.length).toBeGreaterThan(1);
    expect(replies.map((reply) => reply.done)).toEqual([
      ...Array.from({ length: replies.length - 1 }, () => false),
      true,
    ]);
    const all = replies.flatMap((reply) =>
      reply.updates.map((entry) => fromBase64Url(entry.envelope)),
    );
    expect(all).toEqual(frames);
    const seqs = replies.flatMap((reply) => reply.updates.map((entry) => entry.seq));
    expect([...seqs].sort((first, second) => first - second)).toEqual(seqs);
  });

  it('compacts with an editor snapshot and refuses snapshots from viewers or for other senders', async () => {
    const { room, host, approve, keepAlive, store } = await keepAliveRoom();
    const viewer = approve('Grace', 'viewer');
    host.connection.receive(
      dataFrame({ roomId: room.roomId, from: host.user.userId, docId: 'doc1' }),
    );
    await settle(keepAlive);
    const [covered] = (await store?.readDoc(room.roomId, 'doc1'))?.updates ?? [];
    const snapshot = dataFrame({ roomId: room.roomId, from: host.user.userId, docId: 'doc1' });
    const send = (client: Client, envelope: Uint8Array, docId = 'doc1'): void => {
      client.connection.receive(
        controlFrame(room.roomId, client.user.userId, 'store-snapshot', {
          docId,
          coversSeq: covered?.seq ?? 0,
          envelope: toBase64Url(envelope),
        }),
      );
    };
    send(viewer, dataFrame({ roomId: room.roomId, from: viewer.user.userId, docId: 'doc1' }));
    send(host, dataFrame({ roomId: room.roomId, from: viewer.user.userId, docId: 'doc1' }));
    send(host, dataFrame({ roomId: room.roomId, from: host.user.userId, docId: 'doc2' }));
    await settle(keepAlive);
    expect((await store?.readDoc(room.roomId, 'doc1'))?.snapshot).toBeNull();

    send(host, snapshot);
    await settle(keepAlive);
    const doc = await store?.readDoc(room.roomId, 'doc1');
    expect(doc?.snapshot).toEqual(snapshot);
    expect(doc?.updates).toEqual([]);
  });

  it('keeps the room and its editors through a long host absence and pauses new joins', async () => {
    const { room, host, approve, invite, user, fireTimers, directory } = await keepAliveRoom();
    const editor = approve('Ada');
    host.connection.disconnect();
    fireTimers();

    expect(editor.peer.closed).toBeNull();
    expect(directory.has(room.roomId)).toBe(true);
    const stranger = invite(room, user('New'));
    expect(stranger.peer.closed?.code).toBe(CLOSE_CODES.hostOffline);
    const returning = invite(room, editor.user);
    expect(returning.connection.joined).toBe(true);
    expect(editor.peer.closed?.code).toBe(CLOSE_CODES.duplicateUser);
  });

  it('starts the grace period once keep-alive is switched off while the host is away', async () => {
    const { room, host, approve, keepAlive, router, fireTimers, store } = await keepAliveRoom();
    const editor = approve('Ada');
    host.connection.disconnect();
    await keepAlive.disable(room.roomId);
    router.keepAliveChanged(room.roomId);
    fireTimers();

    expect(editor.peer.closed?.code).toBe(CLOSE_CODES.hostOffline);
    expect(await store?.loadRooms()).toEqual([]);
  });

  it('stops storing once a room is full and resumes after compaction', async () => {
    const frame = (from: string): Uint8Array =>
      dataFrame({ roomId: 'r'.repeat(22), from, docId: 'doc1' });
    const size = frame('u'.repeat(43)).byteLength;
    const { room, host, keepAlive, store, logLines } = await keepAliveRoom({
      maxRoomBytes: size * 2 + 10,
    });
    for (let index = 0; index < 4; index += 1) {
      host.connection.receive(
        dataFrame({ roomId: room.roomId, from: host.user.userId, docId: 'doc1' }),
      );
    }
    await settle(keepAlive);
    const doc = await store?.readDoc(room.roomId, 'doc1');
    expect(doc?.updates).toHaveLength(2);
    expect(logLines.filter((line) => line.includes('keep_alive_room_full'))).toHaveLength(1);

    host.connection.receive(
      controlFrame(room.roomId, host.user.userId, 'store-snapshot', {
        docId: 'doc1',
        coversSeq: doc?.updates.at(-1)?.seq ?? 0,
        envelope: toBase64Url(
          dataFrame({ roomId: room.roomId, from: host.user.userId, docId: 'doc1' }),
        ),
      }),
    );
    host.connection.receive(
      dataFrame({ roomId: room.roomId, from: host.user.userId, docId: 'doc1' }),
    );
    await settle(keepAlive);
    expect((await store?.readDoc(room.roomId, 'doc1'))?.updates).toHaveLength(1);
  });
});

describe('keep-alive room records', () => {
  it('persists membership changes and restores the room after a restart', async () => {
    const { room, host, approve, keepAlive, store, user, directory } = await keepAliveRoom();
    const editor = approve('Ada');
    const removed = approve('Mallory');
    host.connection.receive(
      controlFrame(room.roomId, host.user.userId, 'role-set', {
        userId: editor.user.userId,
        role: 'viewer',
      }),
    );
    host.connection.receive(
      controlFrame(room.roomId, host.user.userId, 'remove', { userId: removed.user.userId }),
    );
    const extraInvite = directory.createInvite(room.roomId, null);
    await settle(keepAlive);

    const saved = await store?.loadRooms();
    expect(saved).toHaveLength(1);
    const restored = new RoomDirectory({ maxRooms: 10, idleRoomMs: 1 });
    expect(restored.restore(saved?.[0] ?? { roomId: '', hostUserId: '', state: '' })).toBe(true);
    expect(restored.isKeepAlive(room.roomId)).toBe(true);
    expect(restored.isHostToken(room.roomId, host.user.userId, room.hostToken)).toBe(true);
    expect(restored.isValidInvite(room.roomId, room.invite.inviteToken)).toBe(true);
    expect(restored.isValidInvite(room.roomId, extraInvite?.inviteToken ?? '')).toBe(true);
    expect(restored.roleOf(room.roomId, editor.user.userId)).toBe('viewer');
    expect(restored.isBanned(room.roomId, removed.user.userId)).toBe(true);
    expect(restored.roleOf(room.roomId, user('Nobody').userId)).toBeNull();
    expect(restored.sweep()).toEqual([]);
    expect(restored.restore(saved?.[0] ?? { roomId: '', hostUserId: '', state: '' })).toBe(false);
  });

  it('refuses saved rooms with damaged state', () => {
    const directory = new RoomDirectory({ maxRooms: 10, idleRoomMs: 1 });
    expect(directory.restore({ roomId: 'r1', hostUserId: 'h', state: 'not json' })).toBe(false);
    expect(directory.restore({ roomId: 'r2', hostUserId: 'h', state: '{"members":{}}' })).toBe(
      false,
    );
    expect(directory.restore({ roomId: 'r3', hostUserId: 'bad id!', state: '{}' })).toBe(false);
  });

  it('expires rooms after the retention period and forgets their data', async () => {
    let now = 1_000_000;
    const store = openSqliteStore(':memory:');
    const directory = new RoomDirectory({ maxRooms: 10, idleRoomMs: 1, now: () => now });
    const keepAlive = new KeepAlive({
      store,
      directory,
      logger: createLogger(() => undefined),
      maxRoomBytes: 1_000_000,
      retentionMs: 10_000,
      now: () => now,
    });
    const room = directory.create('host-1');
    await keepAlive.enable(room?.roomId ?? '');
    now += 5_000;
    expect(await keepAlive.expire()).toEqual([]);
    now += 6_000;
    expect(await keepAlive.expire()).toEqual([room?.roomId]);
    expect(await store.loadRooms()).toEqual([]);
    expect(await keepAlive.read('missing', 'doc')).toBeNull();
    await keepAlive.close();
  });

  it('accepts only well-formed envelopes from the sender for the same room and document', () => {
    const good = dataFrame({ roomId: 'r1', from: 'u1', docId: 'd1' });
    expect(isStorableEnvelope(good, 'r1', 'd1', 'u1')).toBe(true);
    expect(isStorableEnvelope(good, 'r2', 'd1', 'u1')).toBe(false);
    expect(isStorableEnvelope(good, 'r1', 'd2', 'u1')).toBe(false);
    expect(isStorableEnvelope(good, 'r1', 'd1', 'u2')).toBe(false);
    expect(
      isStorableEnvelope(
        dataFrame({ roomId: 'r1', from: 'u1', docId: 'd1', type: 'awareness' }),
        'r1',
        'd1',
        'u1',
      ),
    ).toBe(false);
    expect(
      isStorableEnvelope(
        dataFrame({ roomId: 'r1', from: 'u1', docId: 'd1', nonceBytes: 3 }),
        'r1',
        'd1',
        'u1',
      ),
    ).toBe(false);
    expect(isStorableEnvelope(new Uint8Array([1, 2, 3]), 'r1', 'd1', 'u1')).toBe(false);
  });
});
