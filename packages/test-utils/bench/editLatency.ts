import { createServer, type AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import {
  DocRegistry,
  LOCAL_ORIGIN,
  RelayApi,
  RoomClient,
  type ConnectRelaySocket,
  type HttpFetch,
} from '@coedit/core';
import {
  generateDeviceKeyPair,
  generateRoomKey,
  initCrypto,
  toBytes,
  type Credential,
} from '@coedit/protocol';
import { createLogger } from '@coedit/server/logger';
import { createRelayServer } from '@coedit/server/relayServer';
import WebSocket, { type RawData } from 'ws';
import * as Y from 'yjs';

const EDITS = Number(process.env['BENCH_EDITS'] ?? '300');
const MEDIAN_BUDGET_MS = 150;
const EDIT_TIMEOUT_MS = 5_000;
const DOC_ID = 'bench-file';

const fetchJson: HttpFetch = async (url, request) => {
  const response = await fetch(url, {
    method: request.method,
    headers: request.headers,
    ...(request.body === undefined ? {} : { body: request.body }),
  });
  return { status: response.status, json: () => response.json() };
};

const connectWebSocket: ConnectRelaySocket = (url, handlers) => {
  const socket = new WebSocket(url);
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
        socket.send(bytes);
      }
    },
    close: () => {
      socket.close();
    },
  };
};

interface BenchPeer {
  readonly client: RoomClient;
  readonly text: Y.Text;
  readonly doc: Y.Doc;
}

async function connect(
  wsUrl: string,
  roomId: string,
  key: Uint8Array,
  session: { userId: string; token: string },
  credential: Credential,
  waitForSync: boolean,
): Promise<BenchPeer> {
  const client = new RoomClient({
    url: wsUrl,
    roomId,
    userId: session.userId,
    key,
    clientVersion: 'benchmark',
    token: session.token,
    credential,
    connect: connectWebSocket,
    reconnect: false,
  });
  const registry = new DocRegistry({
    send: (type, docId, payload, to) => {
      client.send(type, docId, payload, to);
    },
  });
  client.onMessage.on((message) => {
    registry.handleMessage(message);
  });
  client.onJoinRequest.on((request) => {
    client.sendControl('join-decision', { userId: request.userId, accept: true, role: 'editor' });
  });
  await client.connect();
  const doc = new Y.Doc({ guid: DOC_ID });
  registry.register(DOC_ID, doc);
  if (waitForSync) {
    await registry.whenSynced(DOC_ID);
  }
  return { client, doc, text: doc.getText('content') };
}

function percentile(sorted: readonly number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? Number.NaN;
}

async function measureEdit(from: BenchPeer, to: BenchPeer, marker: string): Promise<number> {
  const started = performance.now();
  const arrived = new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Edit ${marker} did not arrive.`));
    }, EDIT_TIMEOUT_MS);
    const observe = (): void => {
      if (to.text.toJSON().endsWith(marker)) {
        clearTimeout(timer);
        to.text.unobserve(observe);
        resolve(performance.now() - started);
      }
    };
    to.text.observe(observe);
  });
  from.doc.transact(() => {
    from.text.insert(from.text.length, marker);
  }, LOCAL_ORIGIN);
  return arrived;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function main(): Promise<void> {
  await initCrypto();
  const port = await freePort();
  const serverUrl = `http://127.0.0.1:${String(port)}`;
  const server = await createRelayServer(
    {
      maxParticipants: 25,
      maxMessageBytes: 4_194_304,
      publicUrl: serverUrl,
      trustProxy: false,
      extensionId: 'coedit.coedit',
      maxRooms: 10,
    },
    createLogger(() => undefined),
  );
  await new Promise<void>((resolve) => server.http.listen(port, '127.0.0.1', resolve));
  const wsUrl = `ws://127.0.0.1:${String(port)}/v1/ws`;
  try {
    const hostApi = new RelayApi(serverUrl, fetchJson);
    const guestApi = new RelayApi(serverUrl, fetchJson);
    const hostSession = await hostApi.authenticate(generateDeviceKeyPair(), 'Bench Host');
    const guestSession = await guestApi.authenticate(generateDeviceKeyPair(), 'Bench Guest');
    const room = await hostApi.createRoom(hostSession.token);
    const key = generateRoomKey();
    const host = await connect(
      wsUrl,
      room.roomId,
      key,
      hostSession,
      {
        kind: 'host',
        hostToken: room.hostToken,
      },
      false,
    );
    const guest = await connect(
      wsUrl,
      room.roomId,
      key,
      guestSession,
      {
        kind: 'invite',
        inviteToken: room.invite.inviteToken,
      },
      true,
    );
    const samples: number[] = [];
    for (let index = 0; index < EDITS; index += 1) {
      const [from, to] = index % 2 === 0 ? [guest, host] : [host, guest];
      samples.push(await measureEdit(from, to, `<${String(index)}>`));
    }
    host.client.close();
    guest.client.close();
    const sorted = [...samples].sort((first, second) => first - second);
    const median = percentile(sorted, 0.5);
    const p95 = percentile(sorted, 0.95);
    console.log(
      JSON.stringify({
        benchmark: 'edit_latency_local_relay',
        edits: EDITS,
        medianMs: Number(median.toFixed(2)),
        p95Ms: Number(p95.toFixed(2)),
        maxMs: Number((sorted.at(-1) ?? Number.NaN).toFixed(2)),
      }),
    );
    if (!(median < MEDIAN_BUDGET_MS)) {
      throw new Error(
        `Median edit latency ${median.toFixed(1)} ms is over ${String(MEDIAN_BUDGET_MS)} ms.`,
      );
    }
  } finally {
    await server.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
