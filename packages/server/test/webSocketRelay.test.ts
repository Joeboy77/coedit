import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import { decodeEnvelope, toBytes } from '@coedit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import { createLogger } from '../src/logger.js';
import { CLOSE_CODES, RoomRouter } from '../src/relay/roomRouter.js';
import { attachRelay, RELAY_PATH, type AttachedRelay } from '../src/relay/webSocketRelay.js';
import { dataFrame, helloFrame } from './support/frames.js';

interface Running {
  server: Server;
  relay: AttachedRelay;
  url: string;
}

const running: Running[] = [];

async function start(
  options = { maxMessageBytes: 4_096, helloTimeoutMs: 2_000 },
): Promise<Running> {
  const server = createServer();
  const router = new RoomRouter(
    { maxParticipants: 25 },
    createLogger(() => undefined),
  );
  const relay = attachRelay(server, router, options);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const instance = { server, relay, url: `ws://127.0.0.1:${String(port)}` };
  running.push(instance);
  return instance;
}

afterEach(async () => {
  for (const instance of running.splice(0)) {
    await instance.relay.close();
    await new Promise<void>((resolve) =>
      instance.server.close(() => {
        resolve();
      }),
    );
  }
});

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

  static async open(url: string): Promise<TestSocket> {
    const socket = new WebSocket(url);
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
  it('admits clients and routes frames between them', async () => {
    const { url } = await start();
    const alice = await TestSocket.open(`${url}${RELAY_PATH}`);
    alice.socket.send(helloFrame('room', 'alice'));
    await alice.nextMessage();
    const bob = await TestSocket.open(`${url}${RELAY_PATH}`);
    bob.socket.send(helloFrame('room', 'bob'));
    await bob.nextMessage();
    await alice.nextMessage();

    const frame = dataFrame({ roomId: 'room', from: 'alice', docId: 'file' });
    alice.socket.send(frame);

    expect(await bob.nextMessage()).toEqual(frame);
    alice.socket.close();
    const left = decodeEnvelope(await bob.nextMessage());
    expect(left.ok && left.envelope.type).toBe('participant-left');
  });

  it('refuses upgrades on other paths', async () => {
    const { url } = await start();
    const socket = new WebSocket(`${url}/elsewhere`);

    await expect(
      new Promise((_resolve, reject) => {
        socket.once('error', reject);
      }),
    ).rejects.toThrow();
  });

  it('closes connections that send text frames', async () => {
    const { url } = await start();
    const client = await TestSocket.open(`${url}${RELAY_PATH}`);
    client.socket.send('hello');

    expect((await client.closed).code).toBe(1003);
  });

  it('closes connections that send oversized frames', async () => {
    const { url } = await start();
    const client = await TestSocket.open(`${url}${RELAY_PATH}`);
    client.socket.send(new Uint8Array(10_000));

    expect((await client.closed).code).toBe(1009);
  });

  it('closes connections that never say hello', async () => {
    const { url } = await start({ maxMessageBytes: 4_096, helloTimeoutMs: 50 });
    const client = await TestSocket.open(`${url}${RELAY_PATH}`);

    expect(await client.closed).toEqual({
      code: CLOSE_CODES.helloTimeout,
      reason: 'hello_timeout',
    });
  });
});
