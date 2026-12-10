import { createServer, type AddressInfo } from 'node:net';
import {
  DocRegistry,
  HostAiRoom,
  HostClassroom,
  HostComments,
  HostSuggestions,
  RelayApi,
  RoomClient,
  writeManifestEntry,
  writeRoomMeta,
  type ManifestEntry,
} from '@coedit/core';
import {
  generateDeviceKeyPair,
  generateRoomKey,
  initCrypto,
  PROTOCOL_VERSION,
  type GuestRole,
} from '@coedit/protocol';
import { createLogger } from '@coedit/server/logger';
import { createRelayServer, type RelayServer } from '@coedit/server/relayServer';
import * as Y from 'yjs';
import { browserFetch, browserSocket } from '../src/browserNet.js';
import { relaySocketUrl, type WebInvite } from '../src/webInvite.js';

export interface TestRelay {
  readonly serverUrl: string;
  readonly server: RelayServer;
  close(): Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => {
        resolve(port);
      });
    });
  });
}

export async function startRelay(): Promise<TestRelay> {
  await initCrypto();
  const port = await freePort();
  const serverUrl = `http://127.0.0.1:${String(port)}`;
  const server = await createRelayServer(
    {
      maxParticipants: 10,
      maxMessageBytes: 4_194_304,
      publicUrl: serverUrl,
      trustProxy: false,
      extensionId: 'test.coedit',
      maxRooms: 20,
    },
    createLogger(() => undefined),
    { hostGraceMs: 500 },
  );
  await new Promise<void>((resolve) => server.http.listen(port, '127.0.0.1', resolve));
  return {
    serverUrl,
    server,
    close: () => server.close(),
  };
}

export interface SharedFile {
  readonly path: string;
  readonly content?: string;
  readonly entry?: Partial<ManifestEntry>;
}

export interface TestHost {
  readonly userId: string;
  readonly client: RoomClient;
  readonly registry: DocRegistry;
  readonly roomDoc: Y.Doc;
  readonly comments: HostComments;
  readonly suggestions: HostSuggestions;
  readonly ai: HostAiRoom;
  readonly classroom: HostClassroom;
  readonly invite: WebInvite;
  readonly fileIds: ReadonlyMap<string, string>;
  text(path: string): Y.Text;
  close(): void;
}

export async function hostRoom(
  relay: TestRelay,
  files: readonly SharedFile[],
  approveAs: GuestRole | null = 'editor',
): Promise<TestHost> {
  const api = new RelayApi(relay.serverUrl, browserFetch);
  const session = await api.authenticate(generateDeviceKeyPair(), 'Hana');
  const room = await api.createRoom(session.token);
  const key = generateRoomKey();
  const client = new RoomClient({
    url: relaySocketUrl(relay.serverUrl),
    roomId: room.roomId,
    userId: session.userId,
    key,
    clientVersion: 'web-test-host',
    token: session.token,
    credential: { kind: 'host', hostToken: room.hostToken },
    connect: browserSocket,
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
    client.sendControl('join-decision', {
      userId: request.userId,
      accept: approveAs !== null,
      role: approveAs ?? 'viewer',
    });
  });
  await client.connect();
  const roomDoc = new Y.Doc({ guid: room.roomId });
  writeRoomMeta(roomDoc, {
    protocolVersion: PROTOCOL_VERSION,
    hostUserId: session.userId,
    createdAt: Date.now(),
    keepAlive: false,
    scopeKind: 'folder',
  });
  const fileIds = new Map<string, string>();
  const docs = new Map<string, Y.Doc>();
  for (const [index, file] of files.entries()) {
    const fileId = `file${String(index)}`;
    fileIds.set(file.path, fileId);
    writeManifestEntry(roomDoc, fileId, {
      path: file.path,
      kind: 'text',
      size: file.content?.length ?? 0,
      readOnly: false,
      protected: false,
      ...file.entry,
    });
    const doc = new Y.Doc({ guid: fileId });
    doc.getText('content').insert(0, file.content ?? '');
    docs.set(fileId, doc);
    registry.register(fileId, doc);
  }
  registry.register(room.roomId, roomDoc);
  const comments = new HostComments({
    roomId: room.roomId,
    roomDoc,
    client,
    userId: session.userId,
    displayName: 'Hana',
  });
  const textOf = (fileId: string): Y.Text | null => docs.get(fileId)?.getText('content') ?? null;
  const suggestions = new HostSuggestions({
    roomId: room.roomId,
    roomDoc,
    client,
    userId: session.userId,
    displayName: 'Hana',
    textOf,
    load: (fileId) => Promise.resolve(textOf(fileId)),
    setRole: (userId, role) => {
      client.sendControl('role-set', { userId, role });
    },
    credit: () => undefined,
    flush: () => {
      registry.flush();
    },
  });
  const ai = new HostAiRoom({
    roomId: room.roomId,
    roomDoc,
    client,
    userId: session.userId,
    hostUserId: session.userId,
    displayName: 'Hana',
    limit: () => 30,
  });
  const classroom = new HostClassroom({
    roomId: room.roomId,
    roomDoc,
    client,
    userId: session.userId,
    hostUserId: session.userId,
    displayName: 'Hana',
  });
  return {
    userId: session.userId,
    client,
    registry,
    roomDoc,
    comments,
    suggestions,
    ai,
    classroom,
    invite: {
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    },
    fileIds,
    text: (path) => {
      const fileId = fileIds.get(path);
      const doc = fileId === undefined ? undefined : docs.get(fileId);
      if (doc === undefined) {
        throw new Error(`${path} is not shared.`);
      }
      return doc.getText('content');
    },
    close: () => {
      comments.dispose();
      suggestions.dispose();
      ai.dispose();
      classroom.dispose();
      registry.dispose();
      client.close();
    },
  };
}

export async function waitFor(
  condition: () => boolean,
  what: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
