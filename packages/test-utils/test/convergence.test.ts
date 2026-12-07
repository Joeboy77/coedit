import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { codePointBoundary, DOC, settle, startRoom, type Room } from './support.js';

const RUNS = Number(process.env['FUZZ_RUNS'] ?? '60');

const textUnit = fc.constantFrom('a', 'Z', ' ', 'é', '中', '😀', '👩‍💻', '\n', '\r\n', '\t');

type Command =
  | { kind: 'edit'; client: number; at: number; remove: number; insert: string }
  | { kind: 'deliver'; steps: number }
  | { kind: 'tick' }
  | { kind: 'disconnect'; client: number }
  | { kind: 'reconnect'; client: number };

const command: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('edit' as const),
      client: fc.nat(),
      at: fc.double({ min: 0, max: 1, noNaN: true }),
      remove: fc.nat({ max: 4 }),
      insert: fc.string({ unit: textUnit, maxLength: 4 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('deliver' as const),
      steps: fc.integer({ min: 1, max: 25 }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('tick' as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('disconnect' as const), client: fc.nat() }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('reconnect' as const), client: fc.nat() }),
  },
);

async function run(room: Room, commands: readonly Command[]): Promise<void> {
  for (const step of commands) {
    switch (step.kind) {
      case 'edit': {
        const client = room.clients[step.client % room.clients.length];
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
      case 'tick':
        room.scheduler.advance(40);
        break;
      case 'disconnect':
        room.clients[step.client % room.clients.length]?.disconnect();
        break;
      case 'reconnect': {
        const client = room.clients[step.client % room.clients.length];
        if (client !== undefined && !client.isConnected) {
          await client.reconnect();
        }
        break;
      }
    }
  }
  await settle(room);
}

describe('convergence', () => {
  it('brings every client to identical text under random concurrent edits', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 3, max: 5 }),
        fc.array(command, { maxLength: 80 }),
        fc.integer(),
        async (clientCount, commands, seed) => {
          const room = await startRoom(clientCount, 'start 😀\r\nline two é\n', seed);
          await settle(room);
          await run(room, commands);
          const texts = room.clients.map((client) => client.text(DOC));
          expect(new Set(texts).size).toBe(1);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('keeps every inserted token exactly once when nobody deletes', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 5 }),
        fc.array(
          fc.record({
            client: fc.nat(),
            at: fc.double({ min: 0, max: 1, noNaN: true }),
            deliver: fc.nat({ max: 10 }),
            drop: fc.boolean(),
          }),
          { maxLength: 60 },
        ),
        fc.integer(),
        async (clientCount, inserts, seed) => {
          const room = await startRoom(clientCount, '', seed);
          await settle(room);
          const tokens: string[] = [];
          for (const [index, insert] of inserts.entries()) {
            const client = room.clients[insert.client % room.clients.length];
            if (client === undefined) {
              continue;
            }
            if (insert.drop && client.isConnected && index % 7 === 0) {
              client.disconnect();
            }
            const token = `<${client.userId}:${String(index)}>`;
            const text = client.text(DOC);
            const at = Math.floor(insert.at * text.length);
            const safeAt = text.lastIndexOf('>', at - 1) + 1;
            client.edit(DOC, safeAt, 0, token);
            tokens.push(token);
            room.network.deliver(insert.deliver, room.random);
            if (index % 5 === 0) {
              room.scheduler.advance(40);
            }
          }
          await settle(room);
          const finalText = room.clients[0]?.text(DOC) ?? '';
          for (const client of room.clients) {
            expect(client.text(DOC)).toBe(finalText);
          }
          for (const token of tokens) {
            expect(finalText.split(token).length - 1).toBe(1);
          }
          expect(finalText.length).toBe(tokens.join('').length);
        },
      ),
      { numRuns: RUNS },
    );
  });
});
