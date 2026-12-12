import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import {
  decodeFilePayload,
  DocRegistry,
  Emitter,
  encodeFilePayload,
  encodeHistoryRecord,
  fromBase64,
  HostAiRoom,
  HostClassroom,
  HistorySharer,
  HostComments,
  HostLocks,
  HostSuggestions,
  RelayApi,
  ROOM_MAPS,
  RoomClient,
  splitBytes,
  toBase64,
  writeNotebook,
  writeManifestEntry,
  writeRoomMeta,
  type ManifestEntry,
  type NotebookContent,
} from '@coedit/core';
import {
  generateDeviceKeyPair,
  generateRoomKey,
  initCrypto,
  PROTOCOL_VERSION,
  randomId,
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
  readonly notebook?: NotebookContent;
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
  doc(path: string): Y.Doc;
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
      kind: file.notebook === undefined ? 'text' : 'notebook',
      size: file.content?.length ?? 0,
      readOnly: false,
      protected: false,
      ...file.entry,
    });
    const doc = new Y.Doc({ guid: fileId });
    if (file.notebook === undefined) {
      doc.getText('content').insert(0, file.content ?? '');
    } else {
      writeNotebook(doc, file.notebook, randomId);
    }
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
  const docOf = (path: string): Y.Doc => {
    const fileId = fileIds.get(path);
    const doc = fileId === undefined ? undefined : docs.get(fileId);
    if (doc === undefined) {
      throw new Error(`${path} is not shared.`);
    }
    return doc;
  };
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
    text: (path) => docOf(path).getText('content'),
    doc: docOf,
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

export function tunnelPorts(room: TestHost): void {
  const { client } = room;
  const { roomId } = room.invite;
  const sockets = new Map<string, Socket>();
  client.onMessage.on((message) => {
    if (message.type === 'port-open') {
      const opened = decodeFilePayload('port-open', message.payload);
      if (opened === null) {
        return;
      }
      const { streamId } = opened;
      const socket = connect(opened.port, '127.0.0.1');
      sockets.set(streamId, socket);
      socket.on('data', (data: Buffer) => {
        for (const chunk of splitBytes(data)) {
          const payload = encodeFilePayload('port-data', { streamId, data: toBase64(chunk) });
          client.send('port-data', roomId, payload, message.from);
        }
      });
      socket.on('error', () => undefined);
      socket.on('close', () => {
        const payload = encodeFilePayload('port-close', { streamId, reason: 'done' });
        client.send('port-close', roomId, payload, message.from);
      });
    } else if (message.type === 'port-data') {
      const data = decodeFilePayload('port-data', message.payload);
      if (data !== null) {
        sockets.get(data.streamId)?.write(fromBase64(data.data));
      }
    }
  });
}

export function lockLines(room: TestHost): HostLocks {
  const { client, registry, roomDoc, userId } = room;
  const textOf = (fileId: string): Y.Text | null => {
    const path = [...room.fileIds].find(([, id]) => id === fileId)?.[0];
    return path === undefined ? null : room.text(path);
  };
  return new HostLocks({
    roomId: room.invite.roomId,
    roomDoc,
    client,
    userId,
    displayName: 'Hana',
    textOf,
    load: (fileId) => Promise.resolve(textOf(fileId)),
    applied: registry.onApplied,
    textChanged: new Emitter<{ fileId: string; origin: unknown }>(),
    flush: () => {
      registry.flush();
    },
  });
}

export function shareHistory(room: TestHost, path: string, agreed: () => boolean): HistorySharer {
  const docId = room.fileIds.get(path) ?? '';
  return new HistorySharer(room.invite.roomId, room.client, {
    recording: () => true,
    size: () => Promise.resolve(1),
    confirm: () => Promise.resolve(agreed()),
    text: () =>
      Promise.resolve(
        [
          encodeHistoryRecord({ kind: 'person', userId: room.userId, name: 'Hana' }),
          encodeHistoryRecord({ kind: 'file', ts: 1, fileId: docId, path }),
          encodeHistoryRecord({
            kind: 'base',
            ts: 1,
            docId,
            update: Y.encodeStateAsUpdate(room.doc(path)),
          }),
        ].join('\n'),
      ),
  });
}

export function answerFiles(room: TestHost, bytes: ReadonlyMap<string, Uint8Array>): void {
  const { client, roomDoc } = room;
  const { roomId } = room.invite;
  const manifest = roomDoc.getMap<ManifestEntry>(ROOM_MAPS.manifest);
  const find = (path: string): string | undefined =>
    [...manifest].find(([, entry]) => entry.path === path)?.[0];
  client.onMessage.on((message) => {
    if (message.type === 'blob-read') {
      const read = decodeFilePayload('blob-read', message.payload);
      if (read === null) {
        return;
      }
      const { requestId } = read;
      const data = bytes.get(manifest.get(read.fileId)?.path ?? '');
      const payload = encodeFilePayload(
        'blob-data',
        data === undefined
          ? { requestId, ok: false, error: 'not_found' }
          : { requestId, ok: true, data: toBase64(data) },
      );
      client.send('blob-data', roomId, payload, message.from);
    } else if (message.type === 'fs-op') {
      const asked = decodeFilePayload('fs-op', message.payload);
      if (asked === null) {
        return;
      }
      const { operation, requestId } = asked;
      const reply = (error: 'exists' | 'not_found' | null): void => {
        const payload = encodeFilePayload(
          'fs-result',
          error === null ? { requestId, ok: true } : { requestId, ok: false, error },
        );
        client.send('fs-result', roomId, payload, message.from);
      };
      if (operation.op === 'create') {
        if (find(operation.path) !== undefined) {
          reply('exists');
          return;
        }
        const fileId = randomId();
        room.registry.register(fileId, new Y.Doc({ guid: fileId }));
        writeManifestEntry(roomDoc, fileId, {
          path: operation.path,
          kind: operation.kind === 'dir' ? 'dir' : 'text',
          size: 0,
          readOnly: false,
          protected: false,
        });
        reply(null);
        return;
      }
      const fileId = find(operation.op === 'rename' ? operation.from : operation.path);
      const entry = fileId === undefined ? undefined : manifest.get(fileId);
      if (fileId === undefined || entry === undefined) {
        reply('not_found');
        return;
      }
      if (operation.op === 'rename') {
        writeManifestEntry(roomDoc, fileId, { ...entry, path: operation.to });
      } else {
        manifest.delete(fileId);
      }
      reply(null);
    }
  });
}
