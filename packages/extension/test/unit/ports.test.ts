import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createTcpServer, connect } from 'node:net';
import {
  Emitter,
  exchangeHttp,
  PortStreams,
  ROOM_MAPS,
  splitBytes,
  type ReceivedMessage,
} from '@coedit/core';
import { initCrypto, type Role } from '@coedit/protocol';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { PortGuest } from '../../src/ports/portGuest.js';
import { PortHost, type PortClient } from '../../src/ports/portHost.js';
import { localAddress, parsePort, portLabel } from '../../src/ports/portText.js';

beforeAll(async () => {
  await initCrypto();
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

function room(roles: Record<string, Role>) {
  const hostDoc = new Y.Doc();
  const guestDoc = new Y.Doc();
  hostDoc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'wire') {
      Y.applyUpdate(guestDoc, update, 'wire');
    }
  });
  guestDoc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'wire') {
      Y.applyUpdate(hostDoc, update, 'wire');
    }
  });
  const toHost = new Emitter<ReceivedMessage>();
  const toGuest = new Emitter<ReceivedMessage>();
  const left = new Emitter<string>();
  const hostClient: PortClient = {
    onMessage: toHost,
    onParticipantLeft: left,
    roleOf: (userId) => roles[userId] ?? null,
    send: (type, docId, payload) => {
      setImmediate(() => {
        toGuest.emit({ type, docId, from: 'host', directed: true, payload });
      });
    },
  };
  const guestClient = {
    onMessage: toGuest,
    send: (type: ReceivedMessage['type'], docId: string, payload: Uint8Array) => {
      setImmediate(() => {
        toHost.emit({ type, docId, from: 'ama', directed: true, payload });
      });
    },
  };
  const host = new PortHost({ roomId: 'room', roomDoc: hostDoc, client: hostClient });
  const guest = new PortGuest({
    roomId: 'room',
    roomDoc: guestDoc,
    hostUserId: 'host',
    client: guestClient,
  });
  cleanups.push(() => {
    guest.dispose();
    host.dispose();
  });
  const streams = new PortStreams({
    roomId: 'room',
    roomDoc: guestDoc,
    hostUserId: 'host',
    client: guestClient,
  });
  cleanups.push(() => {
    streams.dispose();
  });
  return { host, guest, hostDoc, guestDoc, left, toHost, streams };
}

async function httpServer(body: string): Promise<{ server: Server; port: number }> {
  const server = createHttpServer((_request, response) => {
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  cleanups.push(() => {
    server.close();
  });
  return { server, port: typeof address === 'object' && address !== null ? address.port : 0 };
}

async function freePort(): Promise<number> {
  const probe = createTcpServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return typeof address === 'object' && address !== null ? address.port : 0;
}

function closedWithin(localPort: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(localPort, '127.0.0.1');
    let received = '';
    socket.on('data', (data) => (received += data.toString()));
    socket.on('connect', () => socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n'));
    socket.on('close', () => {
      resolve(received);
    });
    socket.on('error', () => undefined);
  });
}

describe('port sharing', () => {
  it('answers a browser guest’s HTTP request through the tunnel', async () => {
    const big = 'y'.repeat(200_000);
    const { port } = await httpServer(big);
    const { host, streams } = room({ host: 'host', ama: 'viewer' });
    host.share(port, 'web');
    const response = await exchangeHttp(streams.open(port), {
      method: 'GET',
      path: '/',
      headers: [['Accept', '*/*']],
      body: null,
    });
    expect(response.status).toBe(200);
    expect(new TextDecoder().decode(response.body)).toBe(big);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(host.openStreams).toBe(0);
  });

  it('serves a host web server to the guest, including large responses', async () => {
    const big = 'x'.repeat(300_000);
    const { port } = await httpServer(big);
    const { host, guest } = room({ host: 'host', ama: 'viewer' });
    expect(guest.shared()).toEqual([]);
    await expect(guest.open(port)).rejects.toThrow('not sharing');
    host.share(port, '  web app  ');
    expect(guest.shared()).toEqual([{ port, label: 'web app' }]);
    const localPort = await guest.open(port);
    expect(await guest.open(port)).toBe(localPort);
    expect(guest.forwarded()).toEqual([{ port, localPort }]);
    const response = await fetch(localAddress(localPort));
    expect(await response.text()).toBe(big);
    const again = await fetch(localAddress(localPort));
    expect((await again.text()).length).toBe(big.length);
  });

  it('closes connections to ports that are not shared or refuse them', async () => {
    const { host, guest } = room({ host: 'host', ama: 'editor' });
    const silent = await freePort();
    host.share(silent, '');
    const localPort = await guest.open(silent);
    expect(await closedWithin(localPort)).toBe('');
    host.unshare(silent);
    host.unshare(silent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(guest.forwarded()).toEqual([]);
  });

  it('ignores strangers, closes streams when a guest leaves, and restores the port list', async () => {
    const { port } = await httpServer('hello');
    const { host, guest, guestDoc, left } = room({ host: 'host' });
    host.share(port, 'web');
    const localPort = await guest.open(port);
    const stranger = closedWithin(localPort);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(host.openStreams).toBe(0);
    guest.close(port);
    await stranger;
    guestDoc.getMap(ROOM_MAPS.ports).delete(String(port));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(host.shared()).toEqual([{ port, label: 'web' }]);
    left.emit('ama');
    expect(() => {
      for (let index = 0; index < 25; index += 1) {
        host.share(40_000 + index, '');
      }
    }).toThrow('at most');
  });

  it('closes everything when the session ends', async () => {
    const { port } = await httpServer('bye');
    const { host, guest } = room({ host: 'host', ama: 'editor' });
    host.share(port, '');
    const localPort = await guest.open(port);
    guest.dispose();
    guest.dispose();
    host.dispose();
    host.share(port, '');
    await expect(fetch(localAddress(localPort))).rejects.toThrow();
  });
});

describe('port helpers', () => {
  it('parses ports, names them and splits data', () => {
    expect(parsePort(' 3000 ')).toBe(3000);
    expect(['0', '65536', 'abc', '30.5', ''].map(parsePort)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(portLabel({ port: 3000, label: '' })).toBe('Port 3000');
    expect(portLabel({ port: 3000, label: 'web' })).toBe('web (port 3000)');
    expect(splitBytes(new Uint8Array(10), 4).map((chunk) => chunk.length)).toEqual([4, 4, 2]);
    expect(splitBytes(new Uint8Array(0))).toEqual([]);
  });
});
