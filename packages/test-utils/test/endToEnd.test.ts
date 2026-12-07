import { describe, expect, it } from 'vitest';
import { DOC, settle, startRoom } from './support.js';

describe('headless clients through the relay', () => {
  it('give a late joiner the existing text', async () => {
    const room = await startRoom(2, 'const greeting = "hello";\r\n', 1);
    await settle(room);

    expect(room.clients[1]?.text(DOC)).toBe('const greeting = "hello";\r\n');
  });

  it('merge simultaneous edits on the same line without losing text', async () => {
    const room = await startRoom(3, 'let x = 1;', 2);
    await settle(room);
    const [alice, bob, carol] = room.clients;
    alice?.edit(DOC, 0, 0, '// A\n');
    bob?.edit(DOC, 10, 0, ' // B');
    carol?.edit(DOC, 4, 1, 'value');
    await settle(room);

    const texts = room.clients.map((client) => client.text(DOC));
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toContain('// A\n');
    expect(texts[0]).toContain(' // B');
    expect(texts[0]).toContain('value');
    expect(texts[0]).not.toMatch(/\bx\b/);
  });

  it('carries edits made while disconnected once the client rejoins', async () => {
    const room = await startRoom(2, 'base', 3);
    await settle(room);
    const [alice, bob] = room.clients;
    bob?.disconnect();
    room.network.deliverAll(room.random);
    bob?.edit(DOC, 4, 0, ' offline 😀');
    alice?.edit(DOC, 0, 0, 'online ');
    await settle(room);

    expect(alice?.text(DOC)).toBe('online base offline 😀');
    expect(bob?.text(DOC)).toBe('online base offline 😀');
  });

  it('keeps the relay unable to read any edit', async () => {
    const room = await startRoom(2, '', 4);
    await settle(room);
    const secret = 'API_TOKEN_should_not_be_visible';
    room.clients[0]?.edit(DOC, 0, 0, secret);
    await settle(room);

    const decoder = new TextDecoder('utf-8', { fatal: false });
    expect(room.network.frames.length).toBeGreaterThan(0);
    expect(room.network.frames.some((frame) => decoder.decode(frame).includes(secret))).toBe(false);
    expect(room.clients[1]?.text(DOC)).toBe(secret);
  });
});
