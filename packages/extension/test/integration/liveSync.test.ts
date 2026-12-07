import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_ORIGIN, readManifest, writeManifestEntry, writeRoomMeta } from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { COEDIT_SCHEME } from '../../src/fs/coeditFileSystemProvider.js';
import { parseJoinCode } from '../../src/session/joinCode.js';
import { coeditApi, connectPeer, startLocalRelay, waitFor, type LocalRelay } from './support.js';

const INITIAL = 'const greeting = "hello";\r\nconst face = "😀";\r\n';

let relay: LocalRelay;

before(async () => {
  await initCrypto();
  relay = await startLocalRelay();
});

after(async () => {
  await relay.server.close();
});

afterEach(async () => {
  (await coeditApi()).sessions.end();
});

async function typeAtEnd(document: vscode.TextDocument, text: string): Promise<void> {
  const editor = await vscode.window.showTextDocument(document);
  const end = document.positionAt(document.getText().length);
  const applied = await editor.edit((builder) => {
    builder.insert(end, text);
  });
  assert.equal(applied, true);
}

describe('live sync of one file', () => {
  it('lets a guest edit a file the VS Code host shares, in both directions', async () => {
    const api = await coeditApi();
    const directory = mkdtempSync(join(tmpdir(), 'coedit-host-'));
    const path = join(directory, 'shared.ts');
    writeFileSync(path, INITIAL);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
    const session = await api.sessions.host(document, relay.url);
    const code = parseJoinCode(session.joinCode);
    assert.ok(code);

    const guest = await connectPeer(relay.url, code.roomId, code.key, 'guest');
    const roomDoc = new Y.Doc();
    guest.registry.register(code.roomId, roomDoc);
    await guest.registry.whenSynced(code.roomId);
    const [fileId, entry] = [...readManifest(roomDoc)][0] ?? [];
    assert.equal(entry?.path, 'shared.ts');
    assert.ok(fileId);
    const fileDoc = new Y.Doc();
    guest.registry.register(fileId, fileDoc);
    await guest.registry.whenSynced(fileId);
    const guestText = fileDoc.getText('content');
    assert.equal(guestText.toJSON(), INITIAL);

    fileDoc.transact(() => {
      guestText.insert(0, '// from the guest 👋\r\n');
    }, LOCAL_ORIGIN);
    await waitFor(
      () => document.getText().startsWith('// from the guest 👋\r\n'),
      'the guest edit in VS Code',
    );

    await typeAtEnd(document, 'export {};\r\n');
    await waitFor(
      () => guestText.toJSON().endsWith('export {};\r\n'),
      'the host edit at the guest',
    );
    assert.equal(guestText.toJSON(), document.getText());

    const left: string[] = [];
    guest.client.onParticipantLeft.on((userId) => left.push(userId));
    api.sessions.end();
    await waitFor(() => left.length === 1, 'the host to leave');
    guest.client.close();
  });

  it('opens a shared file for a VS Code guest and syncs edits both ways', async () => {
    const api = await coeditApi();
    const roomId = randomId();
    const fileId = randomId();
    const key = generateRoomKey();
    const roomDoc = new Y.Doc();
    writeRoomMeta(roomDoc, {
      protocolVersion: PROTOCOL_VERSION,
      hostUserId: 'host',
      createdAt: Date.now(),
      keepAlive: false,
      scopeKind: 'file',
    });
    writeManifestEntry(roomDoc, fileId, {
      path: 'notes.md',
      kind: 'text',
      size: INITIAL.length,
      readOnly: false,
      protected: false,
    });
    const fileDoc = new Y.Doc();
    const hostText = fileDoc.getText('content');
    hostText.insert(0, INITIAL);
    const host = await connectPeer(relay.url, roomId, key, 'host');
    host.registry.register(roomId, roomDoc);
    host.registry.register(fileId, fileDoc);

    const session = await api.sessions.join({ roomId, key }, relay.url);
    const document = session.document;
    assert.equal(document.uri.scheme, COEDIT_SCHEME);
    assert.equal(document.uri.path, '/notes.md');
    assert.equal(document.getText(), INITIAL);
    await vscode.window.showTextDocument(document);

    fileDoc.transact(() => {
      hostText.insert(hostText.length, 'host line\r\n');
    }, LOCAL_ORIGIN);
    await waitFor(() => document.getText().endsWith('host line\r\n'), 'the host edit in VS Code');

    await typeAtEnd(document, 'guest line 中文\r\n');
    await waitFor(
      () => hostText.toJSON().endsWith('guest line 中文\r\n'),
      'the guest edit at the host',
    );
    assert.equal(hostText.toJSON(), document.getText());
    assert.equal(await document.save(), true);

    host.client.close();
    await waitFor(() => api.sessions.current === null, 'the session to end when the host leaves');
  });

  it('refuses to join when the host is not online', async () => {
    const api = await coeditApi();
    await assert.rejects(
      api.sessions.join({ roomId: randomId(), key: generateRoomKey() }, 'ws://127.0.0.1:9/v1/ws'),
    );
    assert.equal(api.sessions.current, null);
  });
});
