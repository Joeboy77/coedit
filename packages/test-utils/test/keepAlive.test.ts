import type { CreatedRoom } from '@coedit/server/roomDirectory';
import { generateRoomKey, initCrypto } from '@coedit/protocol';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { HeadlessClient } from '../src/headlessClient.js';
import { InMemoryNetwork, type Identity } from '../src/inMemoryNetwork.js';
import { ManualScheduler } from '../src/manualScheduler.js';
import { seededRandom, type Random } from '../src/random.js';

const DOC = 'file';

interface KeptRoom {
  readonly network: InMemoryNetwork;
  readonly scheduler: ManualScheduler;
  readonly random: Random;
  readonly key: Uint8Array;
  readonly created: CreatedRoom;
  readonly hostIdentity: Identity;
  readonly host: HeadlessClient;
  readonly guest: HeadlessClient;
}

async function startKeptRoom(
  initialText: string,
  guests = 1,
): Promise<KeptRoom & { readonly guests: HeadlessClient[] }> {
  await initCrypto();
  const scheduler = new ManualScheduler();
  const network = new InMemoryNetwork({ scheduler, keepAlive: true });
  const random = seededRandom(7);
  const key = generateRoomKey();
  const hostIdentity = network.signIn('Host');
  const created = network.createRoom(hostIdentity);
  const host = await HeadlessClient.join(network, {
    roomId: created.roomId,
    identity: hostIdentity,
    credential: { kind: 'host', hostToken: created.hostToken },
    approveAs: 'editor',
    key,
    scheduler,
    random,
  });
  host.addDoc(DOC).getText('content').insert(0, initialText);
  const joined: HeadlessClient[] = [];
  for (let index = 0; index < guests; index += 1) {
    const guest = await HeadlessClient.join(network, {
      roomId: created.roomId,
      identity: network.signIn(`Guest ${String(index)}`),
      credential: { kind: 'invite', inviteToken: created.invite.inviteToken },
      key,
      scheduler,
      random,
    });
    guest.addDoc(DOC);
    joined.push(guest);
  }
  const [guest] = joined;
  if (guest === undefined) {
    throw new Error('A kept room needs a guest.');
  }
  const room = {
    network,
    scheduler,
    random,
    key,
    created,
    hostIdentity,
    host,
    guest,
    guests: joined,
  };
  await pump(room);
  return room;
}

async function pump(
  room: Pick<KeptRoom, 'network' | 'random'>,
  clients: HeadlessClient[] = [],
): Promise<void> {
  for (let round = 0; round < 20; round += 1) {
    for (const client of clients) {
      client.flush();
    }
    room.network.deliverAll(room.random);
    await room.network.keepAlive?.idle();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function settled<T>(room: KeptRoom, work: Promise<T>): Promise<T> {
  await pump(room);
  return work;
}

async function rejoinHost(room: KeptRoom): Promise<{ host: HeadlessClient; doc: Y.Doc }> {
  const host = await HeadlessClient.join(room.network, {
    roomId: room.created.roomId,
    identity: room.hostIdentity,
    credential: { kind: 'host', hostToken: room.created.hostToken },
    approveAs: 'editor',
    key: room.key,
    scheduler: room.scheduler,
    random: room.random,
  });
  const doc = new Y.Doc({ guid: DOC });
  const state = await settled(room, host.stored.load(DOC, doc));
  expect(state.available).toBe(true);
  host.addDoc(DOC, doc);
  return { host, doc };
}

describe('keep-alive rooms', () => {
  it('lets guests edit while the host is away and rebuilds the host from storage', async () => {
    const room = await startKeptRoom('hello');
    await room.network.keepRoomAlive(room.created.roomId);
    const hostDoc = room.host.docs.get(DOC);
    expect(hostDoc).toBeDefined();
    if (hostDoc === undefined) {
      return;
    }
    expect(await settled(room, room.host.stored.compact(DOC, hostDoc))).toBe(true);

    room.host.close();
    await pump(room);
    room.guest.edit(DOC, 5, 0, ' world');
    await pump(room, [room.guest]);
    room.guest.edit(DOC, 0, 0, '> ');
    await pump(room, [room.guest]);

    const { host } = await rejoinHost(room);
    await pump(room, [host, room.guest]);

    expect(host.text(DOC)).toBe('> hello world');
    expect(room.guest.text(DOC)).toBe('> hello world');
  });

  it('keeps edits made after a compaction', async () => {
    const room = await startKeptRoom('abc');
    await room.network.keepRoomAlive(room.created.roomId);
    room.host.close();
    await pump(room);
    room.guest.edit(DOC, 3, 0, 'def');
    await pump(room, [room.guest]);
    const guestDoc = room.guest.docs.get(DOC);
    if (guestDoc === undefined) {
      throw new Error('The guest has no document.');
    }
    expect(await settled(room, room.guest.stored.compact(DOC, guestDoc))).toBe(true);
    room.guest.edit(DOC, 0, 0, 'xyz');
    await pump(room, [room.guest]);

    const { host } = await rejoinHost(room);
    await pump(room, [host, room.guest]);

    expect(host.text(DOC)).toBe('xyzabcdef');
    expect(room.guest.text(DOC)).toBe('xyzabcdef');
  });

  it('converges after an hour of guest editing with compaction while the host is away', async () => {
    const room = await startKeptRoom('start\n', 2);
    await room.network.keepRoomAlive(room.created.roomId);
    room.host.close();
    await pump(room);
    const minutes = 60;
    const editsPerMinute = 30;
    for (let minute = 0; minute < minutes; minute += 1) {
      for (let edit = 0; edit < editsPerMinute; edit += 1) {
        for (const [index, guest] of room.guests.entries()) {
          const length = guest.text(DOC).length;
          const at = Math.floor(room.random() * (length + 1));
          const remove = room.random() < 0.2 ? Math.min(3, length - at) : 0;
          guest.edit(DOC, at, remove, `${String(index)}${String(minute)}.`);
        }
      }
      await pump(room, room.guests);
      if (minute % 10 === 9) {
        const [guest] = room.guests;
        const doc = guest?.docs.get(DOC);
        if (guest === undefined || doc === undefined) {
          throw new Error('The guest has no document.');
        }
        expect(await settled(room, guest.stored.compact(DOC, doc))).toBe(true);
      }
    }
    const texts = room.guests.map((guest) => guest.text(DOC));
    expect(new Set(texts).size).toBe(1);

    const { host } = await rejoinHost(room);
    await pump(room, [host, ...room.guests]);
    expect(host.text(DOC)).toBe(texts[0]);
    for (const guest of room.guests) {
      expect(guest.text(DOC)).toBe(texts[0]);
    }
  });

  it('reports nothing stored for a room that was never kept', async () => {
    await initCrypto();
    const scheduler = new ManualScheduler();
    const network = new InMemoryNetwork({ scheduler });
    const random = seededRandom(3);
    const identity = network.signIn('Host');
    const created = network.createRoom(identity);
    const host = await HeadlessClient.join(network, {
      roomId: created.roomId,
      identity,
      credential: { kind: 'host', hostToken: created.hostToken },
      key: generateRoomKey(),
      scheduler,
      random,
    });
    const reading = host.stored.read(DOC);
    await pump({ network, random });
    const state = await reading;
    expect(state.available).toBe(false);
    await expect(network.keepRoomAlive(created.roomId)).rejects.toThrow('no keep-alive store');
  });
});
