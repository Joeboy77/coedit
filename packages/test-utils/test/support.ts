import { generateRoomKey, initCrypto } from '@coedit/protocol';
import { HeadlessClient } from '../src/headlessClient.js';
import { InMemoryNetwork } from '../src/inMemoryNetwork.js';
import { ManualScheduler } from '../src/manualScheduler.js';
import { seededRandom, type Random } from '../src/random.js';

export const DOC = 'file';

export interface Room {
  readonly network: InMemoryNetwork;
  readonly scheduler: ManualScheduler;
  readonly clients: HeadlessClient[];
  readonly random: Random;
}

export interface RoomOptions {
  readonly autoReconnect?: boolean;
  readonly hostGraceMs?: number;
}

export async function startRoom(
  clientCount: number,
  initialText: string,
  seed: number,
  options: RoomOptions = {},
): Promise<Room> {
  await initCrypto();
  const scheduler = new ManualScheduler();
  const network = new InMemoryNetwork(
    options.autoReconnect === true
      ? {
          scheduler,
          ...(options.hostGraceMs === undefined ? {} : { hostGraceMs: options.hostGraceMs }),
        }
      : {},
  );
  const random = seededRandom(seed);
  const key = generateRoomKey();
  const identities = Array.from({ length: clientCount }, (_, index) =>
    network.signIn(`User ${String(index)}`),
  );
  const [hostIdentity] = identities;
  if (hostIdentity === undefined) {
    throw new Error('A room needs at least one client.');
  }
  const created = network.createRoom(hostIdentity);
  const clients: HeadlessClient[] = [];
  for (const [index, identity] of identities.entries()) {
    const client = await HeadlessClient.join(network, {
      roomId: created.roomId,
      identity,
      credential:
        index === 0
          ? { kind: 'host', hostToken: created.hostToken }
          : { kind: 'invite', inviteToken: created.invite.inviteToken },
      approveAs: 'editor',
      key,
      scheduler,
      random,
      autoReconnect: options.autoReconnect ?? false,
    });
    const doc = client.addDoc(DOC);
    if (index === 0 && initialText.length > 0) {
      doc.getText('content').insert(0, initialText);
    }
    clients.push(client);
  }
  return { network, scheduler, clients, random };
}

export async function settle(room: Room): Promise<void> {
  for (let round = 0; round < 50; round += 1) {
    room.scheduler.runAll();
    for (const client of room.clients) {
      client.flush();
    }
    room.network.deliverAll(room.random);
    const offline = room.clients.filter((client) => !client.isConnected);
    for (const client of offline) {
      await client.reconnect();
    }
    if (offline.length === 0 && room.network.pendingCount === 0 && room.scheduler.pending === 0) {
      return;
    }
  }
  throw new Error('Room did not settle.');
}

export function codePointBoundary(text: string, index: number): number {
  const before = text.charCodeAt(index - 1);
  const at = text.charCodeAt(index);
  const splitsPair = before >= 0xd800 && before <= 0xdbff && at >= 0xdc00 && at <= 0xdfff;
  return splitsPair ? index - 1 : index;
}

export async function settleOnline(room: Room): Promise<void> {
  for (const client of room.clients) {
    client.goOnline();
  }
  const idle = (): boolean => room.network.pendingCount === 0;
  for (let round = 0; round < 40; round += 1) {
    room.scheduler.advance(31_000);
    for (const client of room.clients) {
      client.flush();
    }
    room.network.deliverAll(room.random);
    await Promise.resolve();
    room.network.deliverAll(room.random);
    const waiting = room.clients.filter((client) => !client.isConnected);
    if (waiting.length === 0 && idle()) {
      room.scheduler.advance(100);
      for (const client of room.clients) {
        client.flush();
      }
      room.network.deliverAll(room.random);
      if (idle()) {
        return;
      }
    }
  }
  throw new Error('Room did not come back online.');
}
