import { CLOSE_CODES, decodeControlBody, decodeEnvelope, toBytes } from '@coedit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import { controlFrame, dataFrame, helloFrame } from './support/frames.js';
import { startRelay, stopRelays } from './support/relayFixture.js';

afterEach(stopRelays);

class TestSocket {
  readonly messages: Uint8Array[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private readonly waiters: (() => void)[] = [];

  constructor(readonly socket: WebSocket) {
    socket.on('message', (data: RawData) => {
      this.messages.push(Uint8Array.from(toBytes(data)));
      for (const waiter of this.waiters.splice(0)) {
        waiter();
      }
    });
    this.closed = new Promise((resolve) => {
      socket.on('close', (code, reason) => {
        resolve({ code, reason: reason.toString() });
      });
    });
  }

  static async open(url: string, answerPings = true): Promise<TestSocket> {
    const socket = new WebSocket(url, { autoPong: answerPings });
    const testSocket = new TestSocket(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => {
        resolve();
      });
      socket.once('error', reject);
    });
    return testSocket;
  }

  async nextMessage(): Promise<Uint8Array> {
    while (this.messages.length === 0) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    const message = this.messages.shift();
    if (message === undefined) {
      throw new Error('No message available.');
    }
    return message;
  }
}

describe('WebSocket relay', () => {
  it('admits a host, holds a guest for approval and routes frames once approved', async () => {
    const running = await startRelay();
    const hostUser = running.user('Host');
    const guestUser = running.user('Guest');
    const room = running.relay.directory.create(hostUser.userId);
    if (room === null) {
      throw new Error('room');
    }
    const host = await TestSocket.open(running.wsUrl);
    host.socket.send(
      helloFrame({
        roomId: room.roomId,
        userId: hostUser.userId,
        token: hostUser.token,
        credential: { kind: 'host', hostToken: room.hostToken },
      }),
    );
    expect(typeOf(await host.nextMessage())).toBe('welcome');

    const guest = await TestSocket.open(running.wsUrl);
    guest.socket.send(
      helloFrame({
        roomId: room.roomId,
        userId: guestUser.userId,
        token: guestUser.token,
        credential: { kind: 'invite', inviteToken: room.invite.inviteToken },
      }),
    );
    expect(typeOf(await guest.nextMessage())).toBe('join-pending');
    expect(typeOf(await host.nextMessage())).toBe('join-request');

    host.socket.send(
      controlFrame(room.roomId, hostUser.userId, 'join-decision', {
        userId: guestUser.userId,
        accept: true,
        role: 'editor',
      }),
    );
    expect(typeOf(await guest.nextMessage())).toBe('welcome');
    expect(typeOf(await host.nextMessage())).toBe('participant-joined');

    const frame = dataFrame({ roomId: room.roomId, from: hostUser.userId, docId: 'file' });
    host.socket.send(frame);
    expect(await guest.nextMessage()).toEqual(frame);

    host.socket.close();
    expect(typeOf(await guest.nextMessage())).toBe('participant-left');
    expect(running.logLines.some((line) => line.includes('participant_joined'))).toBe(true);
  });

  it('closes everyone when the host deletes the room', async () => {
    const running = await startRelay();
    const hostUser = running.user('Host');
    const room = running.relay.directory.create(hostUser.userId);
    if (room === null) {
      throw new Error('room');
    }
    const host = await TestSocket.open(running.wsUrl);
    host.socket.send(
      helloFrame({
        roomId: room.roomId,
        userId: hostUser.userId,
        token: hostUser.token,
        credential: { kind: 'host', hostToken: room.hostToken },
      }),
    );
    await host.nextMessage();
    const response = await fetch(`${running.baseUrl}/v1/rooms/${room.roomId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${hostUser.token}` },
    });

    expect(response.status).toBe(204);
    expect((await host.closed).code).toBe(CLOSE_CODES.roomEnded);
  });

  it('refuses upgrades on other paths', async () => {
    const running = await startRelay();
    const socket = new WebSocket(running.wsUrl.replace('/v1/ws', '/elsewhere'));

    await expect(
      new Promise((_resolve, reject) => {
        socket.once('error', reject);
      }),
    ).rejects.toThrow();
  });

  it('closes connections that send text frames', async () => {
    const running = await startRelay();
    const client = await TestSocket.open(running.wsUrl);
    client.socket.send('hello');

    expect((await client.closed).code).toBe(1003);
  });

  it('closes connections that send oversized frames', async () => {
    const running = await startRelay();
    const client = await TestSocket.open(running.wsUrl);
    client.socket.send(new Uint8Array(10_000));

    expect((await client.closed).code).toBe(1009);
  });

  it('closes connections that never say hello', async () => {
    const running = await startRelay({}, { helloTimeoutMs: 50 });
    const client = await TestSocket.open(running.wsUrl);

    expect(await client.closed).toEqual({
      code: CLOSE_CODES.helloTimeout,
      reason: 'helloTimeout',
    });
  });

  it('says goodbye with the close reason before closing, in case a proxy drops the close frame', async () => {
    const running = await startRelay();
    const hostUser = running.user('Host');
    const room = running.relay.directory.create(hostUser.userId);
    if (room === null) {
      throw new Error('room');
    }
    const guestUser = running.user('Guest');
    const guest = await TestSocket.open(running.wsUrl);
    guest.socket.send(
      helloFrame({
        roomId: room.roomId,
        userId: guestUser.userId,
        token: guestUser.token,
        credential: { kind: 'invite', inviteToken: 'wrong' },
      }),
    );
    const goodbye = decodeEnvelope(await guest.nextMessage());
    expect(goodbye.ok && goodbye.envelope.type).toBe('goodbye');
    expect(goodbye.ok && decodeControlBody('goodbye', goodbye.envelope.body)).toEqual({
      code: CLOSE_CODES.unauthorized,
      reason: 'unauthorized',
    });
    expect((await guest.closed).code).toBe(CLOSE_CODES.unauthorized);
  });

  it('keeps a guest waiting for approval connected past the hello timeout', async () => {
    const running = await startRelay({}, { helloTimeoutMs: 50 });
    const hostUser = running.user('Host');
    const guestUser = running.user('Guest');
    const room = running.relay.directory.create(hostUser.userId);
    if (room === null) {
      throw new Error('room');
    }
    const host = await TestSocket.open(running.wsUrl);
    host.socket.send(
      helloFrame({
        roomId: room.roomId,
        userId: hostUser.userId,
        token: hostUser.token,
        credential: { kind: 'host', hostToken: room.hostToken },
      }),
    );
    expect(typeOf(await host.nextMessage())).toBe('welcome');
    const guest = await TestSocket.open(running.wsUrl);
    guest.socket.send(
      helloFrame({
        roomId: room.roomId,
        userId: guestUser.userId,
        token: guestUser.token,
        credential: { kind: 'invite', inviteToken: room.invite.inviteToken },
      }),
    );
    expect(typeOf(await guest.nextMessage())).toBe('join-pending');
    expect(typeOf(await host.nextMessage())).toBe('join-request');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(guest.socket.readyState).toBe(WebSocket.OPEN);
    host.socket.send(
      controlFrame(room.roomId, hostUser.userId, 'join-decision', {
        userId: guestUser.userId,
        accept: true,
        role: 'viewer',
      }),
    );
    expect(typeOf(await guest.nextMessage())).toBe('welcome');
  });

  it('drops connections that stop answering pings and keeps the ones that answer', async () => {
    const running = await startRelay({}, { helloTimeoutMs: 5_000, heartbeatMs: 40 });
    const silent = await TestSocket.open(running.wsUrl, false);
    const alive = await TestSocket.open(running.wsUrl);
    const pings: number[] = [];
    alive.socket.on('ping', () => pings.push(Date.now()));

    const closed = await silent.closed;
    expect(closed.code).toBe(1006);
    expect(pings.length).toBeGreaterThan(0);
    expect(alive.socket.readyState).toBe(WebSocket.OPEN);
    alive.socket.close();
  });

  it('closes everything when the server shuts down', async () => {
    const running = await startRelay();
    const client = await TestSocket.open(running.wsUrl);
    await running.relay.close();

    await client.closed;
    expect(running.relay.http.listening).toBe(false);
  });
});

function typeOf(bytes: Uint8Array): string | null {
  const decoded = decodeEnvelope(bytes);
  return decoded.ok ? decoded.envelope.type : null;
}
