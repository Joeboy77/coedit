import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { DocRegistry, RelayApi, RoomClient, type CreatedRoom } from '@coedit/core';
import { generateDeviceKeyPair, type Credential, type GuestRole } from '@coedit/protocol';
import { createLogger } from '@coedit/server/logger';
import { createRelayServer, type RelayServer } from '@coedit/server/relayServer';
import * as vscode from 'vscode';
import { EXTENSION_ID } from '../../src/constants.js';
import type { CoEditApi } from '../../src/extension.js';
import { nodeFetch } from '../../src/net/relaySessions.js';
import { connectWebSocket } from '../../src/net/webSocketConnector.js';
import type { ApprovalPrompt, JoinDecision } from '../../src/session/session.js';

export interface LocalRelay {
  readonly server: RelayServer;
  readonly serverUrl: string;
  readonly wsUrl: string;
  readonly logLines: string[];
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) =>
    probe.close(() => {
      resolve();
    }),
  );
  return port;
}

export async function startLocalRelay(): Promise<LocalRelay> {
  const port = await freePort();
  const serverUrl = `http://127.0.0.1:${String(port)}`;
  const logLines: string[] = [];
  const server = await createRelayServer(
    {
      maxParticipants: 25,
      maxMessageBytes: 1_048_576,
      publicUrl: serverUrl,
      trustProxy: false,
      extensionId: EXTENSION_ID,
      maxRooms: 100,
    },
    createLogger((line) => logLines.push(line)),
  );
  await new Promise<void>((resolve) => server.http.listen(port, '127.0.0.1', resolve));
  return { server, serverUrl, wsUrl: `ws://127.0.0.1:${String(port)}/v1/ws`, logLines };
}

export async function coeditApi(): Promise<CoEditApi> {
  const extension = vscode.extensions.getExtension<CoEditApi>(EXTENSION_ID);
  if (extension === undefined) {
    throw new Error('CoEdit is not installed in the test instance.');
  }
  const api = await extension.activate();
  await api.profiles.save({ displayName: 'VS Code User', creditEmail: null });
  return api;
}

export function answerJoinsWith(decision: JoinDecision | null): ApprovalPrompt & {
  readonly asked: string[];
} {
  const asked: string[] = [];
  return {
    asked,
    ask: (request) => {
      asked.push(request.profile.name);
      return Promise.resolve(decision);
    },
    cancel: () => undefined,
  };
}

export interface PeerIdentity {
  readonly userId: string;
  readonly token: string;
  readonly api: RelayApi;
}

export async function signInPeer(relay: LocalRelay, name: string): Promise<PeerIdentity> {
  const api = new RelayApi(relay.serverUrl, nodeFetch);
  const session = await api.authenticate(generateDeviceKeyPair(), name);
  return { userId: session.userId, token: session.token, api };
}

export interface Peer {
  readonly client: RoomClient;
  readonly registry: DocRegistry;
}

export interface PeerOptions {
  readonly approveAs?: GuestRole;
}

export async function connectPeer(
  relay: LocalRelay,
  identity: PeerIdentity,
  roomId: string,
  key: Uint8Array,
  credential: Credential,
  options: PeerOptions = {},
): Promise<Peer> {
  const client = new RoomClient({
    url: relay.wsUrl,
    roomId,
    userId: identity.userId,
    key,
    clientVersion: 'integration-test',
    token: identity.token,
    credential,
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
  const { approveAs } = options;
  if (approveAs !== undefined) {
    client.onJoinRequest.on((request) => {
      client.sendControl('join-decision', {
        userId: request.userId,
        accept: true,
        role: approveAs,
      });
    });
  }
  await client.connect();
  return { client, registry };
}

export async function hostPeer(
  relay: LocalRelay,
  name: string,
  key: Uint8Array,
  approveAs: GuestRole = 'editor',
): Promise<{ peer: Peer; room: CreatedRoom; identity: PeerIdentity }> {
  const identity = await signInPeer(relay, name);
  const room = await identity.api.createRoom(identity.token);
  const peer = await connectPeer(
    relay,
    identity,
    room.roomId,
    key,
    { kind: 'host', hostToken: room.hostToken },
    { approveAs },
  );
  return { peer, room, identity };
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
