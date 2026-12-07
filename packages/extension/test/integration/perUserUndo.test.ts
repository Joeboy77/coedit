import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_ORIGIN,
  readManifest,
  readRoomMeta,
  writeManifestEntry,
  writeRoomMeta,
} from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import { COMMAND_IDS } from '../../src/ui/commandIds.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  guestDocument,
  hostPeer,
  linkOf,
  type LocalRelay,
  openSharedDoc,
  type Peer,
  signInPeer,
  startLocalRelay,
  waitFor,
} from './support.js';

const INITIAL = 'shared line\n';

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
  api.setApprovals(null);
});

async function typeAtEnd(document: vscode.TextDocument, text: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const editor = await vscode.window.showTextDocument(document);
    const end = document.positionAt(document.getText().length);
    const applied = await editor.edit((builder) => {
      builder.insert(end, text);
    });
    if (applied) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Could not type into the editor.');
}

function typeAtStart(peer: Peer, text: Y.Text, content: string): void {
  text.doc?.transact(() => {
    text.insert(0, content);
  }, LOCAL_ORIGIN);
  peer.registry.flush();
}

async function press(command: string): Promise<boolean> {
  return vscode.commands.executeCommand<boolean>(command);
}

describe('per-user undo', () => {
  it('lets a VS Code guest undo and redo only their own typing', async () => {
    const api = await coeditApi();
    const key = generateRoomKey();
    const { peer: host, room, identity } = await hostPeer(relay, 'Headless Host', key);
    const fileId = randomId();
    const roomDoc = new Y.Doc();
    writeRoomMeta(roomDoc, {
      protocolVersion: PROTOCOL_VERSION,
      hostUserId: identity.userId,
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
    host.registry.register(room.roomId, roomDoc);
    host.registry.register(fileId, fileDoc);

    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    const document = await guestDocument(session);
    await vscode.window.showTextDocument(document);

    await typeAtEnd(document, 'guest line\n');
    await waitFor(() => hostText.toJSON().endsWith('guest line\n'), 'the guest line at the host');
    typeAtStart(host, hostText, 'host line\n');
    const both = `host line\n${INITIAL}guest line\n`;
    await waitFor(() => document.getText() === both, 'the host line in VS Code');

    assert.equal(await press(COMMAND_IDS.undo), true);
    const withoutGuest = `host line\n${INITIAL}`;
    assert.equal(document.getText(), withoutGuest);
    await waitFor(() => hostText.toJSON() === withoutGuest, 'the host to see the undo');
    assert.equal(await press(COMMAND_IDS.undo), false);
    assert.equal(document.getText(), withoutGuest);

    assert.equal(await press(COMMAND_IDS.redo), true);
    assert.equal(document.getText(), both);
    await waitFor(() => hostText.toJSON() === both, 'the host to see the redo');
    const cursor = vscode.window.activeTextEditor?.selection.active;
    assert.ok(cursor);
    assert.equal(document.offsetAt(cursor), both.length);

    host.client.close();
    await waitFor(() => api.sessions.current === null, 'the session to end');
  });

  it('lets a VS Code host undo only their own typing', async () => {
    const api = await coeditApi();
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const root = mkdtempSync(join(tmpdir(), 'coedit-undo-'));
    const path = join(root, 'notes.md');
    writeFileSync(path, INITIAL);
    const host = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const invite = parseInviteLink(linkOf(host));
    assert.ok(invite);
    const identity = await signInPeer(relay, 'Kofi');
    const guest = await connectPeer(relay, identity, invite.roomId, invite.key, {
      kind: 'invite',
      inviteToken: invite.inviteToken,
    });
    const roomDoc = new Y.Doc();
    guest.registry.register(invite.roomId, roomDoc);
    await guest.registry.whenSynced(invite.roomId);
    const hostUserId = readRoomMeta(roomDoc)?.hostUserId;
    assert.ok(hostUserId !== undefined);
    const fileId = [...readManifest(roomDoc)].find(([, entry]) => entry.path === 'notes.md')?.[0];
    assert.ok(fileId !== undefined);
    const guestText = await openSharedDoc(guest, invite.roomId, hostUserId, fileId);

    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
    await vscode.window.showTextDocument(document);
    await typeAtEnd(document, 'host line\n');
    await waitFor(() => guestText.toJSON().endsWith('host line\n'), 'the host line at the guest');
    typeAtStart(guest, guestText, 'guest line\n');
    const both = `guest line\n${INITIAL}host line\n`;
    await waitFor(() => document.getText() === both, 'the guest line in VS Code');

    assert.equal(await press(COMMAND_IDS.undo), true);
    const withoutHost = `guest line\n${INITIAL}`;
    assert.equal(document.getText(), withoutHost);
    await waitFor(() => guestText.toJSON() === withoutHost, 'the guest to see the undo');
    assert.equal(await press(COMMAND_IDS.redo), true);
    await waitFor(() => guestText.toJSON() === both, 'the guest to see the redo');

    guest.client.close();
  });
});
