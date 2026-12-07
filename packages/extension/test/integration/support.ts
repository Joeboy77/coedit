import type { AddressInfo } from 'node:net';
import { DocRegistry, RoomClient } from '@coedit/core';
import { createLogger } from '@coedit/server/logger';
import { createRelayServer, type RelayServer } from '@coedit/server/relayServer';
import * as vscode from 'vscode';
import { EXTENSION_ID } from '../../src/constants.js';
import type { CoEditApi } from '../../src/extension.js';
import { connectWebSocket } from '../../src/net/webSocketConnector.js';

export interface LocalRelay {
  readonly server: RelayServer;
  readonly url: string;
}

export async function startLocalRelay(): Promise<LocalRelay> {
  const server = createRelayServer(
    { maxParticipants: 25, maxMessageBytes: 1_048_576 },
    createLogger(() => undefined),
  );
  await new Promise<void>((resolve) => server.http.listen(0, '127.0.0.1', resolve));
  const { port } = server.http.address() as AddressInfo;
  return { server, url: `ws://127.0.0.1:${String(port)}/v1/ws` };
}

export async function coeditApi(): Promise<CoEditApi> {
  const extension = vscode.extensions.getExtension<CoEditApi>(EXTENSION_ID);
  if (extension === undefined) {
    throw new Error('CoEdit is not installed in the test instance.');
  }
  return extension.activate();
}

export interface Peer {
  readonly client: RoomClient;
  readonly registry: DocRegistry;
}

export async function connectPeer(
  url: string,
  roomId: string,
  key: Uint8Array,
  userId: string,
): Promise<Peer> {
  const client = new RoomClient({
    url,
    roomId,
    userId,
    key,
    clientVersion: 'integration-test',
    connect: connectWebSocket,
  });
  const registry = new DocRegistry({
    send: (type, docId, payload, to) => {
      client.send(type, docId, payload, to);
    },
  });
  client.onMessage.on((message) => {
    registry.handleMessage(message);
  });
  await client.connect();
  return { client, registry };
}

export async function waitFor(
  condition: () => boolean,
  description: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${description}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
