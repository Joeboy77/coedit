import { CLOSE_CODES } from '@coedit/protocol';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { codePointBoundary, DOC, settleOnline, startRoom, type Room } from './support.js';

const RUNS = Number(process.env['FUZZ_RUNS'] ?? '60');
const HOST_GRACE_MS = 300_000;

type Command =
  | { kind: 'edit'; client: number; at: number; remove: number; insert: string }
  | { kind: 'deliver'; steps: number }
  | { kind: 'wait'; milliseconds: number }
  | { kind: 'drop'; client: number }
  | { kind: 'outage'; client: number }
  | { kind: 'restore'; client: number };

const textUnit = fc.constantFrom('a', 'Z', ' ', 'é', '中', '😀', '\n', '\r\n');

const command: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('edit' as const),
      client: fc.nat(),
      at: fc.double({ min: 0, max: 1, noNaN: true }),
      remove: fc.nat({ max: 3 }),
      insert: fc.string({ unit: textUnit, maxLength: 3 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('deliver' as const),
      steps: fc.integer({ min: 1, max: 30 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('wait' as const),
      milliseconds: fc.integer({ min: 10, max: 20_000 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('drop' as const), client: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('outage' as const), client: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('restore' as const), client: fc.nat() }) },
);

async function run(room: Room, commands: readonly Command[]): Promise<void> {
  for (const step of commands) {
    const client = 'client' in step ? room.clients[step.client % room.clients.length] : undefined;
    switch (step.kind) {
      case 'edit': {
        if (client === undefined) {
          break;
        }
        const text = client.text(DOC);
        const start = codePointBoundary(text, Math.floor(step.at * text.length));
        const end = codePointBoundary(text, Math.min(text.length, start + step.remove));
        client.edit(DOC, start, end - start, step.insert);
        break;
      }
      case 'deliver':
        room.network.deliver(step.steps, room.random);
        break;
      case 'wait':
        room.scheduler.advance(step.milliseconds);
        await Promise.resolve();
        break;
      case 'drop':
        client?.disconnect();
        break;
      case 'outage':
        client?.goOffline();
        break;
      case 'restore':
        client?.goOnline();
        break;
    }
  }
  await settleOnline(room);
}

function typeTokens(room: Room, round: number, tokens: string[]): void {
  for (const client of room.clients) {
    const token = `<${client.userId.slice(0, 4)}:${String(round)}>`;
    const text = client.text(DOC);
    client.edit(DOC, text.length, 0, token);
    tokens.push(token);
  }
}

function expectEveryToken(room: Room, tokens: readonly string[]): void {
  const finalText = room.clients[0]?.text(DOC) ?? '';
  for (const client of room.clients) {
    expect(client.text(DOC)).toBe(finalText);
  }
  for (const token of tokens) {
    expect(finalText.split(token).length - 1).toBe(1);
  }
}

describe('resilience', () => {
  it('converges under random drops, outages and long waits with automatic reconnection', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 4 }),
        fc.array(command, { maxLength: 60 }),
        fc.integer(),
        async (clientCount, commands, seed) => {
          const room = await startRoom(clientCount, 'start 😀\r\nline é\n', seed, {
            autoReconnect: true,
            hostGraceMs: 24 * 60 * 60_000,
          });
          await settleOnline(room);
          await run(room, commands);
          const texts = room.clients.map((client) => client.text(DOC));
          expect(new Set(texts).size).toBe(1);
          expect(room.clients.every((client) => client.isConnected)).toBe(true);
        },
      ),
      { numRuns: RUNS },
    );
  });

  for (const [side, index] of [
    ['a guest', 1],
    ['the host', 0],
  ] as const) {
    it(`loses no edits when ${side} loses the network for 60 seconds`, async () => {
      const room = await startRoom(3, '', 7, { autoReconnect: true, hostGraceMs: HOST_GRACE_MS });
      await settleOnline(room);
      const offline = room.clients[index];
      if (offline === undefined) {
        throw new Error('missing client');
      }
      const tokens: string[] = [];
      offline.goOffline();
      for (let second = 0; second < 60; second += 5) {
        typeTokens(room, second, tokens);
        room.scheduler.advance(5_000);
        for (const client of room.clients) {
          client.flush();
        }
        room.network.deliverAll(room.random);
        await Promise.resolve();
      }
      expect(offline.isConnected).toBe(false);
      expect(offline.isReconnecting).toBe(true);
      await settleOnline(room);
      expectEveryToken(room, tokens);
      expect(room.network.directory.size).toBe(1);
    });
  }

  it('closes the room when the host stays away past the grace period', async () => {
    const room = await startRoom(3, 'text', 3, { autoReconnect: true, hostGraceMs: HOST_GRACE_MS });
    await settleOnline(room);
    const [host, ...guests] = room.clients;
    const closes: number[] = [];
    for (const guest of guests) {
      guest.client?.onClose.on((info) => closes.push(info.code));
    }
    host?.goOffline();
    room.network.deliverAll(room.random);
    room.scheduler.advance(HOST_GRACE_MS - 1_000);
    room.network.deliverAll(room.random);
    expect(closes).toEqual([]);
    room.scheduler.advance(2_000);
    room.network.deliverAll(room.random);
    expect(closes).toEqual([CLOSE_CODES.hostOffline, CLOSE_CODES.hostOffline]);
    expect(guests.every((guest) => !guest.isConnected && !guest.isReconnecting)).toBe(true);
    expect(room.network.directory.size).toBe(0);
  });
});
