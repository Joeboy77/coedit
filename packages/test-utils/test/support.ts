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

export async function startRoom(
  clientCount: number,
  initialText: string,
  seed: number,
): Promise<Room> {
  await initCrypto();
  const network = new InMemoryNetwork();
  const scheduler = new ManualScheduler();
  const random = seededRandom(seed);
  const key = generateRoomKey();
  const clients: HeadlessClient[] = [];
  for (let index = 0; index < clientCount; index += 1) {
    const client = await HeadlessClient.join(network, {
      roomId: 'room',
      userId: `user${String(index)}`,
      key,
      scheduler,
      random,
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
