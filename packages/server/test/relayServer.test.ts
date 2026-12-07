import type { AddressInfo } from 'node:net';
import { decodeEnvelope, toBytes } from '@coedit/protocol';
import { describe, expect, it } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import { createLogger } from '../src/logger.js';
import { createRelayServer } from '../src/relayServer.js';
import { helloFrame } from './support/frames.js';

describe('createRelayServer', () => {
  it('serves health checks and relay connections on one port, then closes cleanly', async () => {
    const lines: string[] = [];
    const relay = createRelayServer(
      { maxParticipants: 5, maxMessageBytes: 65_536 },
      createLogger((line) => lines.push(line)),
    );
    await new Promise<void>((resolve) => relay.http.listen(0, '127.0.0.1', resolve));
    const { port } = relay.http.address() as AddressInfo;

    const health = await fetch(`http://127.0.0.1:${String(port)}/v1/health`);
    expect(health.status).toBe(200);

    const socket = new WebSocket(`ws://127.0.0.1:${String(port)}/v1/ws`);
    const welcome = new Promise<Uint8Array>((resolve) => {
      socket.once('message', (data: RawData) => {
        resolve(toBytes(data));
      });
    });
    await new Promise<void>((resolve) =>
      socket.once('open', () => {
        resolve();
      }),
    );
    socket.send(helloFrame('room', 'alice'));
    const decoded = decodeEnvelope(await welcome);
    expect(decoded.ok && decoded.envelope.type).toBe('welcome');
    expect(relay.router.participantsOf('room')).toEqual(['alice']);

    const closed = new Promise<void>((resolve) =>
      socket.once('close', () => {
        resolve();
      }),
    );
    await relay.close();
    await closed;
    expect(relay.http.listening).toBe(false);
    expect(lines.some((line) => line.includes('participant_joined'))).toBe(true);
  });
});
