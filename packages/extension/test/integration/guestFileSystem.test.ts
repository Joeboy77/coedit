import * as assert from 'node:assert/strict';
import {
  decodeFilePayload,
  encodeFilePayload,
  fromBase64,
  readManifest,
  ROOM_MAPS,
  toBase64,
  writeManifestEntry,
  writeRoomMeta,
  type FileMessageType,
  type FilePayload,
  type FsOperation,
  type ManifestEntry,
} from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import {
  coeditApi,
  hostPeer,
  startLocalRelay,
  waitFor,
  type LocalRelay,
  type Peer,
} from './support.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]);
const MAIN = 'export function main() {}\n';

let relay: LocalRelay;

before(async () => {
  await initCrypto();
  relay = await startLocalRelay();
});

after(async () => {
  await relay.server.close();
});

afterEach(async () => {
  const api = await coeditApi();
  api.sessions.end();
});

interface FakeHost {
  readonly peer: Peer;
  readonly roomDoc: Y.Doc;
  readonly mainId: string;
  readonly mainText: Y.Text;
  readonly operations: FsOperation[];
  readonly saves: string[];
  readonly opens: string[];
  add(entry: ManifestEntry): void;
  pathsInManifest(): string[];
}

function entry(
  path: string,
  kind: ManifestEntry['kind'],
  extra: Partial<ManifestEntry> = {},
): ManifestEntry {
  return { path, kind, size: 0, readOnly: kind === 'binary', protected: false, ...extra };
}

function applyOperation(roomDoc: Y.Doc, operation: FsOperation): void {
  const map = roomDoc.getMap<unknown>(ROOM_MAPS.manifest);
  const manifest = readManifest(roomDoc);
  roomDoc.transact(() => {
    switch (operation.op) {
      case 'create':
        writeManifestEntry(
          roomDoc,
          randomId(),
          entry(operation.path, operation.kind === 'dir' ? 'dir' : 'text', {
            size: operation.content === undefined ? 0 : fromBase64(operation.content).byteLength,
          }),
        );
        return;
      case 'rename':
        for (const [fileId, current] of manifest) {
          if (current.path === operation.from || current.path.startsWith(`${operation.from}/`)) {
            writeManifestEntry(roomDoc, fileId, {
              ...current,
              path: `${operation.to}${current.path.slice(operation.from.length)}`,
            });
          }
        }
        return;
      case 'delete':
        for (const [fileId, current] of manifest) {
          if (current.path === operation.path || current.path.startsWith(`${operation.path}/`)) {
            map.delete(fileId);
          }
        }
        return;
    }
  });
}

async function fakeHost(
  roomKey: Uint8Array,
): Promise<FakeHost & { roomId: string; inviteToken: string }> {
  const { peer, room, identity } = await hostPeer(relay, 'Folder Host', roomKey);
  const roomDoc = new Y.Doc();
  writeRoomMeta(roomDoc, {
    protocolVersion: PROTOCOL_VERSION,
    hostUserId: identity.userId,
    createdAt: Date.now(),
    keepAlive: false,
    scopeKind: 'folder',
  });
  const mainId = randomId();
  writeManifestEntry(roomDoc, randomId(), entry('src', 'dir'));
  writeManifestEntry(roomDoc, mainId, entry('src/main.ts', 'text', { size: MAIN.length }));
  writeManifestEntry(
    roomDoc,
    randomId(),
    entry('.env', 'binary', { protected: true, readOnly: true }),
  );
  writeManifestEntry(roomDoc, randomId(), entry('img.png', 'binary', { size: PNG.length }));
  const imageId = [...readManifest(roomDoc)].find(([, value]) => value.path === 'img.png')?.[0];
  const mainDoc = new Y.Doc();
  const mainText = mainDoc.getText('content');
  mainText.insert(0, MAIN);
  peer.registry.register(room.roomId, roomDoc);
  peer.registry.register(mainId, mainDoc);
  const operations: FsOperation[] = [];
  const saves: string[] = [];
  const opens: string[] = [];
  const reply = <T extends FileMessageType>(to: string, type: T, payload: FilePayload<T>): void => {
    peer.registry.flush();
    peer.client.send(type, room.roomId, encodeFilePayload(type, payload), to);
  };
  peer.client.onMessage.on((message) => {
    switch (message.type) {
      case 'doc-open': {
        const payload = decodeFilePayload('doc-open', message.payload);
        if (payload !== null) {
          opens.push(payload.fileId);
        }
        return;
      }
      case 'save': {
        const payload = decodeFilePayload('save', message.payload);
        if (payload !== null) {
          saves.push(payload.fileId);
        }
        return;
      }
      case 'blob-read': {
        const payload = decodeFilePayload('blob-read', message.payload);
        if (payload !== null) {
          reply(
            message.from,
            'blob-data',
            payload.fileId === imageId
              ? { requestId: payload.requestId, ok: true, data: toBase64(PNG) }
              : { requestId: payload.requestId, ok: false, error: 'protected' },
          );
        }
        return;
      }
      case 'fs-op': {
        const payload = decodeFilePayload('fs-op', message.payload);
        if (payload !== null) {
          operations.push(payload.operation);
          applyOperation(roomDoc, payload.operation);
          reply(message.from, 'fs-result', { requestId: payload.requestId, ok: true });
        }
        return;
      }
      case 'sync-step1':
      case 'sync-step2':
      case 'doc-update':
      case 'awareness':
      case 'blob-data':
      case 'fs-result':
      case 'run-start':
      case 'run-stop':
      case 'run-output':
      case 'run-state':
      case 'follow-me':
      case 'comment-op':
      case 'comment-result':
      case 'history-request':
      case 'history-data':
      case 'changes-request':
      case 'changes-data':
      case 'lock-op':
      case 'lock-result':
      case 'suggest-op':
      case 'suggest-result':
      case 'debug-op':
      case 'debug-result':
      case 'debug-output':
      case 'ai-ask':
      case 'ai-file':
      case 'hand':
      case 'copy-sync':
      case 'copy-update':
      case 'cell-run':
      case 'ai-result':
      case 'terminal-input':
      case 'terminal-output':
      case 'port-open':
      case 'port-data':
      case 'port-close':
        return;
    }
  });
  return {
    peer,
    roomDoc,
    mainId,
    mainText,
    operations,
    saves,
    opens,
    roomId: room.roomId,
    inviteToken: room.invite.inviteToken,
    add: (value) => {
      writeManifestEntry(roomDoc, randomId(), value);
    },
    pathsInManifest: () => [...readManifest(roomDoc).values()].map((value) => value.path).sort(),
  };
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  return vscode.workspace.fs.stat(uri).then(
    () => true,
    () => false,
  );
}

async function rejectsWith(action: Thenable<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(Promise.resolve(action), (error: Error) => pattern.test(error.message));
}

describe('guest file system for a shared folder', () => {
  it('browses, reads, writes and reorganises files through the host', async () => {
    const api = await coeditApi();
    const key = generateRoomKey();
    const host = await fakeHost(key);
    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: host.roomId,
      inviteToken: host.inviteToken,
      key,
    });
    const root = session.rootUri;
    const at = (path: string): vscode.Uri => vscode.Uri.joinPath(root, ...path.split('/'));

    const listing = (await vscode.workspace.fs.readDirectory(root)).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    assert.deepEqual(listing, [
      ['.env', vscode.FileType.File],
      ['img.png', vscode.FileType.File],
      ['src', vscode.FileType.Directory],
    ]);
    assert.deepEqual(await vscode.workspace.fs.readDirectory(at('src')), [
      ['main.ts', vscode.FileType.File],
    ]);

    assert.equal(
      (await vscode.workspace.fs.stat(at('.env'))).permissions,
      vscode.FilePermission.Readonly,
    );
    await rejectsWith(vscode.workspace.fs.readFile(at('.env')), /Protected by host/);
    await rejectsWith(vscode.workspace.fs.delete(at('.env')), /Protected by host/);
    assert.deepEqual(await vscode.workspace.fs.readFile(at('img.png')), PNG);
    assert.equal(
      (await vscode.workspace.fs.stat(at('img.png'))).permissions,
      vscode.FilePermission.Readonly,
    );
    await rejectsWith(
      vscode.workspace.fs.writeFile(at('img.png'), new Uint8Array([1])),
      /read-only/,
    );

    const document = await vscode.workspace.openTextDocument(at('src/main.ts'));
    assert.equal(document.getText(), MAIN);
    assert.deepEqual(host.opens, [host.mainId]);
    const editor = await vscode.window.showTextDocument(document);
    await editor.edit((builder) => {
      builder.insert(new vscode.Position(0, 0), '// guest\n');
    });
    await waitFor(
      () => host.mainText.toJSON().startsWith('// guest\n'),
      'the guest edit at the host',
    );
    assert.equal(await document.save(), true);
    await waitFor(() => host.saves.includes(host.mainId), 'the save request at the host');

    await vscode.workspace.fs.writeFile(at('src/added.ts'), new TextEncoder().encode('added'));
    assert.deepEqual(host.operations[0], {
      op: 'create',
      path: 'src/added.ts',
      kind: 'file',
      content: toBase64(new TextEncoder().encode('added')),
    });
    assert.equal(await exists(at('src/added.ts')), true);
    await vscode.workspace.fs.createDirectory(at('docs'));
    assert.equal((await vscode.workspace.fs.stat(at('docs'))).type, vscode.FileType.Directory);
    await vscode.workspace.fs.rename(at('src/added.ts'), at('docs/added.ts'));
    assert.equal(await exists(at('src/added.ts')), false);
    assert.equal(await exists(at('docs/added.ts')), true);
    await rejectsWith(
      vscode.workspace.fs.rename(at('docs/added.ts'), at('src/main.ts')),
      /exists/i,
    );
    await vscode.workspace.fs.delete(at('docs'), { recursive: true });
    assert.equal(await exists(at('docs')), false);
    assert.deepEqual(host.pathsInManifest(), ['.env', 'img.png', 'src', 'src/main.ts']);

    host.add(entry('late.ts', 'text'));
    await waitFor(() => session.files.entryAt('late.ts') !== null, 'a file the host adds later');
    assert.equal(await exists(at('late.ts')), true);

    host.peer.client.close();
    await waitFor(() => api.sessions.current === null, 'the session to end');
    await assert.rejects(
      Promise.resolve(vscode.workspace.fs.stat(at('late.ts'))),
      (error: vscode.FileSystemError) => error.code === 'FileNotFound',
    );
  });

  it('refuses every change from a viewer before asking the host', async () => {
    const api = await coeditApi();
    const key = generateRoomKey();
    const { peer, room, identity } = await hostPeer(relay, 'Strict Folder Host', key, 'viewer');
    const roomDoc = new Y.Doc();
    writeRoomMeta(roomDoc, {
      protocolVersion: PROTOCOL_VERSION,
      hostUserId: identity.userId,
      createdAt: Date.now(),
      keepAlive: false,
      scopeKind: 'folder',
    });
    writeManifestEntry(roomDoc, randomId(), entry('notes.md', 'text'));
    peer.registry.register(room.roomId, roomDoc);
    const operations: string[] = [];
    peer.client.onMessage.on((message) => {
      if (message.type === 'fs-op' || message.type === 'save') {
        operations.push(message.type);
      }
    });
    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    const at = (path: string): vscode.Uri => vscode.Uri.joinPath(session.rootUri, path);
    assert.equal(
      (await vscode.workspace.fs.stat(session.rootUri)).permissions,
      vscode.FilePermission.Readonly,
    );
    await rejectsWith(vscode.workspace.fs.writeFile(at('new.md'), new Uint8Array()), /viewing/);
    await rejectsWith(vscode.workspace.fs.createDirectory(at('dir')), /viewing/);
    await rejectsWith(vscode.workspace.fs.delete(at('notes.md')), /viewing/);
    await rejectsWith(vscode.workspace.fs.rename(at('notes.md'), at('n.md')), /viewing/);
    assert.deepEqual(operations, []);
    peer.client.close();
    await waitFor(() => api.sessions.current === null, 'the session to end');
  });
});
