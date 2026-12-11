import type { Socket } from 'node:net';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import {
  DocRegistry,
  encodeFilePayload,
  RelayApi,
  RoomClient,
  type CreatedRoom,
} from '@coedit/core';
import { generateDeviceKeyPair, type Credential, type GuestRole } from '@coedit/protocol';
import type { KeepAliveStore } from '@coedit/server/keepAliveStore';
import { createLogger } from '@coedit/server/logger';
import { policySchema } from '@coedit/server/policy';
import { createRelayServer, type RelayServer } from '@coedit/server/relayServer';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { EXTENSION_ID } from '../../src/constants.js';
import type { CoEditApi } from '../../src/extension.js';
import type { RunAnswer, RunRequest } from '../../src/run/hostRunner.js';
import { fileShareRequest } from '../../src/host/shareRequests.js';
import type { GuestSession } from '../../src/session/guestSession.js';
import type { ShareRequest } from '../../src/session/hostSession.js';
import { nodeFetch } from '../../src/net/relaySessions.js';
import { connectWebSocket } from '../../src/net/webSocketConnector.js';
import type { ApprovalPrompt, JoinDecision, ReturnReview } from '../../src/session/session.js';

export interface LocalRelay {
  readonly server: RelayServer;
  readonly serverUrl: string;
  readonly wsUrl: string;
  readonly logLines: string[];
  dropConnections(): void;
}

export const TEST_HOST_GRACE_MS = 2_000;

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

export interface LocalRelayOptions {
  readonly store?: KeepAliveStore;
  readonly policy?: unknown;
}

export async function startLocalRelay(options: LocalRelayOptions = {}): Promise<LocalRelay> {
  const port = await freePort();
  const serverUrl = `http://127.0.0.1:${String(port)}`;
  const logLines: string[] = [];
  const server = await createRelayServer(
    {
      maxParticipants: 25,
      maxMessageBytes: 4_194_304,
      publicUrl: serverUrl,
      trustProxy: false,
      extensionId: EXTENSION_ID,
      maxRooms: 100,
      ...(options.policy === undefined ? {} : { policy: policySchema.parse(options.policy) }),
    },
    createLogger((line) => logLines.push(line)),
    {
      hostGraceMs: TEST_HOST_GRACE_MS,
      ...(options.store === undefined ? {} : { store: options.store }),
    },
  );
  const sockets = new Set<Socket>();
  server.http.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.http.listen(port, '127.0.0.1', resolve));
  return {
    server,
    serverUrl,
    wsUrl: `ws://127.0.0.1:${String(port)}/v1/ws`,
    logLines,
    dropConnections: () => {
      for (const socket of sockets) {
        socket.destroy();
      }
    },
  };
}

const RECENT_LOG_LINES = 60;
const recentLines: string[] = [];
let followingLog = false;

export function recentLogLines(): readonly string[] {
  return recentLines;
}

export async function coeditApi(): Promise<CoEditApi> {
  const extension = vscode.extensions.getExtension<CoEditApi>(EXTENSION_ID);
  if (extension === undefined) {
    throw new Error('CoEdit is not installed in the test instance.');
  }
  const api = await extension.activate();
  if (!followingLog) {
    followingLog = true;
    api.log.onLine.on((line) => {
      recentLines.push(`${line.level}: ${line.message}`);
      recentLines.splice(0, Math.max(0, recentLines.length - RECENT_LOG_LINES));
    });
  }
  await api.profiles.save({ displayName: 'VS Code User', creditEmail: null });
  const settings = vscode.workspace.getConfiguration('coedit');
  if (settings.get<boolean>('addWorkspaceFolder') !== false) {
    await settings.update('addWorkspaceFolder', false, vscode.ConfigurationTarget.Global);
  }
  return api;
}

export function linkOf(session: { readonly inviteLink: string | null }): string {
  if (session.inviteLink === null) {
    throw new Error('The host has no working invite link.');
  }
  return session.inviteLink;
}

export function shareOf(document: vscode.TextDocument): ShareRequest {
  const request = fileShareRequest(document.uri);
  if (request === null) {
    throw new Error(`Cannot share ${document.uri.toString()}.`);
  }
  return request;
}

export async function guestDocument(session: GuestSession): Promise<vscode.TextDocument> {
  const uri = session.firstSharedFile();
  if (uri === null) {
    throw new Error('The session has no shared text file.');
  }
  return vscode.workspace.openTextDocument(uri);
}

export function answerJoinsWith(
  decision: JoinDecision | null,
  acceptRuleChanges = false,
  applyReturn = true,
  runAnswer: RunAnswer | null = null,
  shareHistory = false,
  shareChanges = false,
): ApprovalPrompt & {
  readonly asked: string[];
  readonly ruleChanges: string[];
  readonly reviews: ReturnReview[];
  readonly runs: RunRequest[];
  readonly historyShares: string[];
  readonly changesShares: string[];
} {
  const asked: string[] = [];
  const ruleChanges: string[] = [];
  const reviews: ReturnReview[] = [];
  const runs: RunRequest[] = [];
  const historyShares: string[] = [];
  const changesShares: string[] = [];
  return {
    changesShares,
    confirmChangesShare: (name) => {
      changesShares.push(name);
      return Promise.resolve(shareChanges);
    },
    historyShares,
    confirmHistoryShare: (name) => {
      historyShares.push(name);
      return Promise.resolve(shareHistory);
    },
    asked,
    ruleChanges,
    reviews,
    runs,
    confirmRun: (request) => {
      runs.push(request);
      return Promise.resolve(runAnswer);
    },
    reviewReturn: (review) => {
      reviews.push(review);
      return Promise.resolve(applyReturn);
    },
    ask: (request) => {
      asked.push(request.profile.name);
      return Promise.resolve(decision);
    },
    cancel: () => undefined,
    confirmRuleChange: (path) => {
      ruleChanges.push(path);
      return Promise.resolve(acceptRuleChanges);
    },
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
  client.onConnectionChange.on((state) => {
    if (state === 'open') {
      registry.resync();
    }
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
  detail?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for ${description}.${detail === undefined ? '' : ` ${detail()}`}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function openSharedDoc(
  peer: Peer,
  roomId: string,
  hostUserId: string,
  fileId: string,
): Promise<Y.Text> {
  const doc = new Y.Doc();
  peer.client.send('doc-open', roomId, encodeFilePayload('doc-open', { fileId }), hostUserId);
  peer.registry.register(fileId, doc);
  await peer.registry.whenSynced(fileId);
  return doc.getText('content');
}
