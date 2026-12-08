import { createServer, type AddressInfo } from 'node:net';
import {
  DocRegistry,
  RelayApi,
  RoomClient,
  type ConnectRelaySocket,
  type HttpFetch,
  type RelaySession,
} from '@coedit/core';
import { generateDeviceKeyPair, initCrypto, toBytes, type Credential } from '@coedit/protocol';
import { createLogger } from '@coedit/server/logger';
import { createRelayServer } from '@coedit/server/relayServer';
import WebSocket, { type RawData } from 'ws';
import * as Y from 'yjs';

export const DOC_ID = 'bench-file';

export interface LocalRelay {
  readonly serverUrl: string;
  readonly wsUrl: string;
  close(): Promise<void>;
}

export interface BenchPeer {
  readonly client: RoomClient;
  readonly registry: DocRegistry;
  readonly doc: Y.Doc;
  readonly text: Y.Text;
  readonly sentBytes: () => number;
}

export interface PeerOptions {
  readonly waitForSync?: boolean;
  readonly batchDelayMs?: number;
  readonly approveJoins?: boolean;
}

function fetchFrom(address: string): HttpFetch {
  return async (url, request) => {
    const response = await fetch(url, {
      method: request.method,
      headers: { ...request.headers, 'x-forwarded-for': address },
      ...(request.body === undefined ? {} : { body: request.body }),
    });
    return { status: response.status, json: () => response.json() };
  };
}

function socketFrom(address: string, counter: { bytes: number }): ConnectRelaySocket {
  return (url, handlers) => {
    const socket = new WebSocket(url, { headers: { 'x-forwarded-for': address } });
    socket.on('open', () => {
      handlers.onOpen();
    });
    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        handlers.onMessage(toBytes(data));
      }
    });
    socket.on('close', (code: number, reason: Buffer) => {
      handlers.onClose(code, reason.toString());
    });
    socket.on('error', () => undefined);
    return {
      send: (bytes) => {
        if (socket.readyState === WebSocket.OPEN) {
          counter.bytes += bytes.length;
          socket.send(bytes);
        }
      },
      close: () => {
        socket.close();
      },
    };
  };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export async function startRelay(maxParticipants = 25): Promise<LocalRelay> {
  await initCrypto();
  const port = await freePort();
  const serverUrl = `http://127.0.0.1:${String(port)}`;
  const server = await createRelayServer(
    {
      maxParticipants,
      maxMessageBytes: 4_194_304,
      publicUrl: serverUrl,
      trustProxy: true,
      extensionId: 'coedit.coedit',
      maxRooms: 10,
    },
    createLogger(() => undefined),
  );
  await new Promise<void>((resolve) => server.http.listen(port, '127.0.0.1', resolve));
  return {
    serverUrl,
    wsUrl: `ws://127.0.0.1:${String(port)}/v1/ws`,
    close: () => server.close(),
  };
}

export interface SignedIn {
  readonly api: RelayApi;
  readonly session: RelaySession;
  readonly address: string;
}

export async function signIn(relay: LocalRelay, name: string, index: number): Promise<SignedIn> {
  const address = `10.0.${String(Math.floor(index / 250))}.${String((index % 250) + 1)}`;
  const api = new RelayApi(relay.serverUrl, fetchFrom(address));
  return { api, session: await api.authenticate(generateDeviceKeyPair(), name), address };
}

export async function connectPeer(
  relay: LocalRelay,
  roomId: string,
  key: Uint8Array,
  signedIn: SignedIn,
  credential: Credential,
  options: PeerOptions = {},
): Promise<BenchPeer> {
  const counter = { bytes: 0 };
  const client = new RoomClient({
    url: relay.wsUrl,
    roomId,
    userId: signedIn.session.userId,
    key,
    clientVersion: 'benchmark',
    token: signedIn.session.token,
    credential,
    connect: socketFrom(signedIn.address, counter),
    reconnect: false,
  });
  const registry = new DocRegistry(
    {
      send: (type, docId, payload, to) => {
        client.send(type, docId, payload, to);
      },
    },
    options.batchDelayMs === undefined ? {} : { batchDelayMs: options.batchDelayMs },
  );
  client.onMessage.on((message) => {
    registry.handleMessage(message);
  });
  if (options.approveJoins === true) {
    client.onJoinRequest.on((request) => {
      client.sendControl('join-decision', { userId: request.userId, accept: true, role: 'editor' });
    });
  }
  await client.connect();
  const doc = new Y.Doc({ guid: DOC_ID });
  registry.register(DOC_ID, doc);
  if (options.waitForSync === true) {
    await registry.whenSynced(DOC_ID);
  }
  return { client, registry, doc, text: doc.getText('content'), sentBytes: () => counter.bytes };
}

export function percentile(sorted: readonly number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? Number.NaN;
}

export function report(name: string, values: Record<string, number>): void {
  console.log(JSON.stringify({ benchmark: name, ...values }));
}

export function run(main: () => Promise<void>): void {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
