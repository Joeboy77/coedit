import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_ORIGIN, readManifest, writeManifestEntry, writeRoomMeta } from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { COEDIT_SCHEME } from '../../src/fs/coeditFileSystemProvider.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  guestDocument,
  shareOf,
  hostPeer,
  signInPeer,
  startLocalRelay,
  waitFor,
  type LocalRelay,
} from './support.js';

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
  const api = await coeditApi();
  api.sessions.end();
  api.setApprovals(null);
});

const TYPING_ATTEMPTS = 5;

async function typeAtEnd(document: vscode.TextDocument, text: string): Promise<boolean> {
  for (let attempt = 0; attempt < TYPING_ATTEMPTS; attempt += 1) {
    const editor = await vscode.window.showTextDocument(document);
    const end = document.positionAt(document.getText().length);
    const applied = await editor.edit((builder) => {
      builder.insert(end, text);
    });
    if (applied) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

async function sharedFile(name: string, text: string): Promise<vscode.TextDocument> {
  const directory = mkdtempSync(join(tmpdir(), 'coedit-host-'));
  const path = join(directory, name);
  writeFileSync(path, text);
  return vscode.workspace.openTextDocument(vscode.Uri.file(path));
}

function hostedRoomDocs(hostUserId: string, fileId: string, path: string) {
  const roomDoc = new Y.Doc();
  writeRoomMeta(roomDoc, {
    protocolVersion: PROTOCOL_VERSION,
    hostUserId,
    createdAt: Date.now(),
    keepAlive: false,
    scopeKind: 'file',
  });
  writeManifestEntry(roomDoc, fileId, {
    path,
    kind: 'text',
    size: INITIAL.length,
    readOnly: false,
    protected: false,
  });
  const fileDoc = new Y.Doc();
  fileDoc.getText('content').insert(0, INITIAL);
  return { roomDoc, fileDoc };
}

describe('live sync of one file', () => {
  it('lets an approved guest edit a file the VS Code host shares, in both directions', async () => {
    const api = await coeditApi();
    const approvals = answerJoinsWith({ accept: true, role: 'editor' });
    api.setApprovals(approvals);
    const document = await sharedFile('shared.ts', INITIAL);
    const session = await api.sessions.host(shareOf(document), relay.serverUrl);
    const invite = parseInviteLink(session.inviteLink);
    assert.ok(invite);
    assert.equal(invite.serverUrl, relay.serverUrl);

    const identity = await signInPeer(relay, 'Remote Guest');
    const guest = await connectPeer(relay, identity, invite.roomId, invite.key, {
      kind: 'invite',
      inviteToken: invite.inviteToken,
    });
    assert.deepEqual(approvals.asked, ['Remote Guest']);
    assert.equal(guest.client.role, 'editor');
    const roomDoc = new Y.Doc();
    guest.registry.register(invite.roomId, roomDoc);
    await guest.registry.whenSynced(invite.roomId);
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

    assert.equal(await typeAtEnd(document, 'export {};\r\n'), true);
    await waitFor(
      () => guestText.toJSON().endsWith('export {};\r\n'),
      'the host edit at the guest',
    );
    assert.equal(guestText.toJSON(), document.getText());

    const departures: string[] = [];
    guest.client.onParticipantLeft.on((userId) => departures.push(`left:${userId}`));
    guest.client.onClose.on((info) => departures.push(`closed:${String(info.code)}`));
    api.sessions.end();
    await waitFor(() => departures.length > 0, 'the guest to learn the session ended');
    assert.ok(
      departures[0]?.startsWith('left:') === true || departures[0] === 'closed:4411',
      departures.join(', '),
    );
    guest.client.close();
    await waitFor(() => !relay.server.directory.has(invite.roomId), 'the room to be deleted');
  });

  it('never admits a guest the host declines', async () => {
    const api = await coeditApi();
    api.setApprovals(answerJoinsWith({ accept: false, role: 'viewer' }));
    const session = await api.sessions.host(
      shareOf(await sharedFile('secret.ts', INITIAL)),
      relay.serverUrl,
    );
    const invite = parseInviteLink(session.inviteLink);
    assert.ok(invite);
    const identity = await signInPeer(relay, 'Uninvited');

    await assert.rejects(
      connectPeer(relay, identity, invite.roomId, invite.key, {
        kind: 'invite',
        inviteToken: invite.inviteToken,
      }),
      (error: { close?: { code: number } }) => error.close?.code === 4402,
    );
    assert.deepEqual(relay.server.router.participantsOf(invite.roomId).length, 1);
  });

  it('lets the host remove a guest', async () => {
    const api = await coeditApi();
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const session = await api.sessions.host(
      shareOf(await sharedFile('team.ts', INITIAL)),
      relay.serverUrl,
    );
    const invite = parseInviteLink(session.inviteLink);
    assert.ok(invite);
    const identity = await signInPeer(relay, 'Short Stay');
    const guest = await connectPeer(relay, identity, invite.roomId, invite.key, {
      kind: 'invite',
      inviteToken: invite.inviteToken,
    });
    const closed: number[] = [];
    guest.client.onClose.on((info) => closed.push(info.code));
    session.remove(identity.userId);

    await waitFor(() => closed.length === 1, 'the guest to be removed');
    assert.deepEqual(closed, [4405]);
  });

  it('opens a shared file for a VS Code guest after approval and syncs edits both ways', async () => {
    const api = await coeditApi();
    const key = generateRoomKey();
    const { peer: host, room, identity } = await hostPeer(relay, 'Headless Host', key);
    const fileId = randomId();
    const { roomDoc, fileDoc } = hostedRoomDocs(identity.userId, fileId, 'notes.md');
    const hostText = fileDoc.getText('content');
    host.registry.register(room.roomId, roomDoc);
    host.registry.register(fileId, fileDoc);

    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    const document = await guestDocument(session);
    assert.equal(document.uri.scheme, COEDIT_SCHEME);
    assert.equal(document.uri.path, '/notes.md');
    assert.equal(document.getText(), INITIAL);
    assert.equal(session.ownRole, 'editor');
    await vscode.window.showTextDocument(document);

    fileDoc.transact(() => {
      hostText.insert(hostText.length, 'host line\r\n');
    }, LOCAL_ORIGIN);
    await waitFor(() => document.getText().endsWith('host line\r\n'), 'the host edit in VS Code');

    assert.equal(await typeAtEnd(document, 'guest line 中文\r\n'), true);
    await waitFor(
      () => hostText.toJSON().endsWith('guest line 中文\r\n'),
      'the guest edit at the host',
    );
    assert.equal(hostText.toJSON(), document.getText());
    assert.equal(await document.save(), true);

    host.client.close();
    await waitFor(() => api.sessions.current === null, 'the session to end when the host leaves');
  });

  it('keeps a VS Code viewer read-only until the host allows editing', async () => {
    const api = await coeditApi();
    const key = generateRoomKey();
    const { peer: host, room, identity } = await hostPeer(relay, 'Strict Host', key, 'viewer');
    const fileId = randomId();
    const { roomDoc, fileDoc } = hostedRoomDocs(identity.userId, fileId, 'readme.md');
    const hostText = fileDoc.getText('content');
    host.registry.register(room.roomId, roomDoc);
    host.registry.register(fileId, fileDoc);

    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    const document = await guestDocument(session);
    assert.equal(session.ownRole, 'viewer');
    const stat = await vscode.workspace.fs.stat(document.uri);
    assert.equal(stat.permissions, vscode.FilePermission.Readonly);

    fileDoc.transact(() => {
      hostText.insert(0, 'host says hi\r\n');
    }, LOCAL_ORIGIN);
    await waitFor(
      () => document.getText().startsWith('host says hi\r\n'),
      'the host edit at the viewer',
    );

    const before = hostText.toJSON();
    await typeAtEnd(document, 'viewer typing\r\n');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(hostText.toJSON(), before);

    const roleChanges: string[] = [];
    session.onRoleChanged.on((role) => roleChanges.push(role));
    host.client.sendControl('role-set', {
      userId: session.presence.people()[0]?.userId ?? '',
      role: 'editor',
    });
    await waitFor(() => roleChanges.includes('editor'), 'the promotion to editor');
    const writable = await vscode.workspace.fs.stat(document.uri);
    assert.equal(writable.permissions, undefined);

    host.client.close();
    await waitFor(() => api.sessions.current === null, 'the session to end');
  });

  it('never sends the room key to the server', async () => {
    const api = await coeditApi();
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const requests: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      requests.push(
        `${input instanceof Request ? input.url : input.toString()} ${JSON.stringify(init ?? {})}`,
      );
      return realFetch(input, init);
    };
    try {
      const session = await api.sessions.host(
        shareOf(await sharedFile('key.ts', INITIAL)),
        relay.serverUrl,
      );
      const invite = parseInviteLink(session.inviteLink);
      assert.ok(invite);
      const keyText = new URL(session.inviteLink).hash.slice('#k='.length);
      api.sessions.end();
      await waitFor(() => !relay.server.directory.has(invite.roomId), 'the room to be deleted');

      assert.ok(requests.length >= 1);
      assert.equal(requests.join('\n').includes(keyText), false);
      assert.equal(relay.logLines.join('\n').includes(keyText), false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('explains why joining failed', async () => {
    const api = await coeditApi();
    const key = generateRoomKey();
    const { peer: host, room } = await hostPeer(relay, 'Host', key);
    await assert.rejects(
      api.sessions.join({
        serverUrl: relay.serverUrl,
        roomId: room.roomId,
        inviteToken: 'revoked-or-made-up',
        key,
      }),
      /no longer valid/,
    );
    host.client.close();
    assert.equal(api.sessions.current, null);
  });
});

describe('unreliable connections', () => {
  async function joinHeadlessHost() {
    const api = await coeditApi();
    const key = generateRoomKey();
    const { peer: host, room, identity } = await hostPeer(relay, 'Flaky Host', key);
    const fileId = randomId();
    const { roomDoc, fileDoc } = hostedRoomDocs(identity.userId, fileId, 'notes.md');
    host.registry.register(room.roomId, roomDoc);
    host.registry.register(fileId, fileDoc);
    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    const document = await guestDocument(session);
    return { api, key, host, room, identity, roomDoc, fileDoc, fileId, session, document };
  }

  it('keeps a VS Code guest editing through a dropped connection', async () => {
    const { api, host, fileDoc, session, document } = await joinHeadlessHost();
    const hostText = fileDoc.getText('content');
    const states: string[] = [];
    session.status.onChange.on((state) => states.push(state));

    relay.dropConnections();
    await waitFor(() => session.status.state === 'reconnecting', 'the guest to start reconnecting');
    assert.match(api.statusBar.text ?? '', /sync~spin/);
    assert.equal(await typeAtEnd(document, 'written offline\r\n'), true);

    await waitFor(() => session.status.state === 'connected', 'the guest to reconnect');
    await waitFor(
      () => hostText.toJSON().endsWith('written offline\r\n'),
      'the offline edit at the host',
    );
    fileDoc.transact(() => {
      hostText.insert(hostText.length, 'after the drop\r\n');
    }, LOCAL_ORIGIN);
    await waitFor(
      () => document.getText().endsWith('after the drop\r\n'),
      'the host edit after reconnecting',
    );
    assert.equal(hostText.toJSON(), document.getText());
    assert.equal(states[0], 'reconnecting');
    assert.equal(api.sessions.current, session);
    host.client.close();
  });

  it('makes shared files read-only while the host is away and editable when they return', async () => {
    const { api, key, host, room, identity, roomDoc, fileDoc, fileId, session, document } =
      await joinHeadlessHost();
    const permissions = async (): Promise<vscode.FilePermission | undefined> =>
      (await vscode.workspace.fs.stat(document.uri)).permissions;
    assert.equal(await permissions(), undefined);

    host.client.close();
    await waitFor(() => session.status.state === 'host_away', 'the host to be away');
    assert.equal(await permissions(), vscode.FilePermission.Readonly);
    assert.match(api.statusBar.text ?? '', /debug-disconnect/);

    const returned = await connectPeer(relay, identity, room.roomId, key, {
      kind: 'host',
      hostToken: room.hostToken,
    });
    returned.registry.register(room.roomId, roomDoc);
    returned.registry.register(fileId, fileDoc);
    await waitFor(() => session.status.state === 'connected', 'the host to come back');
    assert.equal(await permissions(), undefined);
    assert.equal(api.sessions.current, session);

    returned.client.close();
    await waitFor(() => api.sessions.current === null, 'the session to end after the grace period');
  });
});
