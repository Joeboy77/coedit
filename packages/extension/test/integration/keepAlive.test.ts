import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  LOCAL_ORIGIN,
  readManifest,
  readRoomMeta,
  StoredDocs,
  writeManifestEntry,
  writeRoomMeta,
  type ManifestEntry,
} from '@coedit/core';
import {
  decodeEnvelope,
  generateRoomKey,
  initCrypto,
  openEnvelope,
  PROTOCOL_VERSION,
  randomId,
} from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import type { HostSession } from '../../src/session/hostSession.js';
import { parseInviteLink, type Invite } from '../../src/session/inviteLink.js';
import { memoryKeepAliveStore, type MemoryKeepAliveStore } from './memoryStore.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  hostPeer,
  linkOf,
  type LocalRelay,
  openSharedDoc,
  type Peer,
  signInPeer,
  startLocalRelay,
  waitFor,
} from './support.js';

const MARKER = 'COEDIT-KEPT-SECRET-41c2';
const APP = 'const a = 1;\n';

let relay: LocalRelay;
let store: MemoryKeepAliveStore;

before(async () => {
  await initCrypto();
  store = memoryKeepAliveStore();
  relay = await startLocalRelay({ store });
});

after(async () => {
  await relay.server.close();
});

afterEach(async () => {
  const api = await coeditApi();
  api.sessions.end();
  api.setApprovals(null);
  for (const kept of await api.sessions.keptRooms()) {
    await api.sessions.forgetKept(kept.roomId);
  }
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'coedit-kept-'));
  const write = (path: string, content: string): void => {
    const target = join(root, ...path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  write('.env', `API_KEY=${MARKER}\n`);
  write('src/app.ts', APP);
  write('src/util.ts', 'export const util = 2;\n');
  return root;
}

function inviteOf(host: HostSession): Invite {
  const invite = parseInviteLink(linkOf(host));
  if (invite === null) {
    throw new Error('The host invite link did not parse.');
  }
  return invite;
}

function fileIdAt(roomDoc: Y.Doc, path: string): string {
  const found = [...readManifest(roomDoc)].find(([, entry]) => entry.path === path);
  if (found === undefined) {
    throw new Error(`${path} is not shared.`);
  }
  return found[0];
}

function typeInto(peer: Peer, text: Y.Text, index: number, content: string): void {
  const doc = text.doc;
  if (doc === null) {
    throw new Error('The text has no document.');
  }
  doc.transact(() => {
    text.insert(index, content);
  }, LOCAL_ORIGIN);
  peer.registry.flush();
}

function storedUpdates(roomId: string, docId: string): number {
  return store.docs.get(roomId)?.get(docId)?.updates.length ?? 0;
}

interface KeptSetup {
  readonly root: string;
  readonly host: HostSession;
  readonly invite: Invite;
  readonly guest: Peer;
  readonly roomDoc: Y.Doc;
  readonly appId: string;
  readonly app: Y.Text;
  readonly hostUserId: string;
}

async function keptRoomWithGuest(applyReturn: boolean): Promise<KeptSetup> {
  const api = await coeditApi();
  api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }, false, applyReturn));
  const root = project();
  const host = await api.sessions.host(folderShareRequest(vscode.Uri.file(root)), relay.serverUrl);
  await host.setKeepAlive(true);
  const invite = inviteOf(host);
  const identity = await signInPeer(relay, 'Kofi');
  const guest = await connectPeer(relay, identity, invite.roomId, invite.key, {
    kind: 'invite',
    inviteToken: invite.inviteToken,
  });
  const roomDoc = new Y.Doc();
  guest.registry.register(invite.roomId, roomDoc);
  await guest.registry.whenSynced(invite.roomId);
  const meta = readRoomMeta(roomDoc);
  assert.equal(meta?.keepAlive, true);
  const hostUserId = meta.hostUserId;
  const appId = fileIdAt(roomDoc, 'src/app.ts');
  const app = await openSharedDoc(guest, invite.roomId, hostUserId, appId);
  return { root, host, invite, guest, roomDoc, appId, app, hostUserId };
}

async function stepAway(setup: KeptSetup): Promise<void> {
  const api = await coeditApi();
  api.sessions.end('stepped_away');
  await setup.host.settled;
  await waitFor(
    () => !setup.guest.client.participants.has(setup.hostUserId),
    'the guest to see the host leave',
  );
}

async function editWhileAway(setup: KeptSetup, content: string): Promise<void> {
  const before = storedUpdates(setup.invite.roomId, setup.appId);
  typeInto(setup.guest, setup.app, 0, content);
  await waitFor(
    () => storedUpdates(setup.invite.roomId, setup.appId) > before,
    'the relay to keep the guest edit',
  );
}

describe('keep-alive rooms', () => {
  it('keeps guests editing while the host is away and merges both sides on return', async () => {
    const api = await coeditApi();
    const setup = await keptRoomWithGuest(true);
    const appPath = join(setup.root, 'src', 'app.ts');
    typeInto(setup.guest, setup.app, setup.app.length, 'const b = 2;\n');
    await waitFor(
      () => readFileSync(appPath, 'utf8') === `${APP}const b = 2;\n`,
      'the first guest edit to reach the disk',
    );

    await stepAway(setup);
    assert.equal(api.sessions.current, null);
    await editWhileAway(setup, '// by Kofi\n');
    writeFileSync(appPath, `${APP}const b = 2;\n// by host\n`);

    const kept = (await api.sessions.keptRooms()).find(
      (room) => room.roomId === setup.invite.roomId,
    );
    assert.ok(kept);
    const resumed = await api.sessions.resumeHost(kept);
    assert.ok(resumed);
    assert.equal(resumed.keepAlive, true);

    const expected = `// by Kofi\n${APP}const b = 2;\n// by host\n`;
    assert.equal(readFileSync(appPath, 'utf8'), expected);
    await waitFor(() => setup.app.toJSON() === expected, 'the guest to receive the host edit');

    const protectedId = fileIdAt(setup.roomDoc, '.env');
    assert.equal(store.docs.get(setup.invite.roomId)?.has(protectedId) ?? false, false);
    for (const bytes of store.allCiphertext(setup.invite.roomId)) {
      const decoded = decodeEnvelope(bytes);
      assert.ok(decoded.ok);
      const payload = openEnvelope(setup.invite.key, decoded.envelope, 8_000_000);
      assert.ok(payload);
      assert.equal(new TextDecoder().decode(payload).includes(MARKER), false);
    }

    api.sessions.end();
    await resumed.settled;
    await waitFor(() => !store.rooms.has(setup.invite.roomId), 'the relay to delete the room');
    assert.deepEqual(
      (await api.sessions.keptRooms()).map((room) => room.roomId),
      [],
    );
    setup.guest.client.close();
  });

  it('changes nothing on disk when the host cancels the review', async () => {
    const api = await coeditApi();
    const setup = await keptRoomWithGuest(false);
    const appPath = join(setup.root, 'src', 'app.ts');
    await stepAway(setup);
    await editWhileAway(setup, '// pending\n');
    const kept = (await api.sessions.keptRooms()).find(
      (room) => room.roomId === setup.invite.roomId,
    );
    assert.ok(kept);
    assert.equal(await api.sessions.resumeHost(kept), null);
    assert.equal(readFileSync(appPath, 'utf8'), APP);
    assert.equal(api.sessions.current, null);
    assert.ok(store.rooms.has(setup.invite.roomId));

    await api.sessions.endKeptRoom(kept);
    await waitFor(() => !store.rooms.has(setup.invite.roomId), 'the relay to delete the room');
    assert.deepEqual(await api.sessions.keptRooms(), []);
    setup.guest.client.close();
  });

  it('lets a guest keep editing and open stored files while the host is away', async () => {
    const api = await coeditApi();
    const key = generateRoomKey();
    const { peer, room, identity } = await hostPeer(relay, 'Ama', key);
    const entry = (path: string, kind: ManifestEntry['kind']): ManifestEntry => ({
      path,
      kind,
      size: 0,
      readOnly: false,
      protected: false,
    });
    const roomDoc = new Y.Doc();
    writeRoomMeta(roomDoc, {
      protocolVersion: PROTOCOL_VERSION,
      hostUserId: identity.userId,
      createdAt: Date.now(),
      keepAlive: true,
      scopeKind: 'folder',
    });
    const mainId = randomId();
    const otherId = randomId();
    writeManifestEntry(roomDoc, randomId(), entry('src', 'dir'));
    writeManifestEntry(roomDoc, mainId, entry('src/main.ts', 'text'));
    writeManifestEntry(roomDoc, otherId, entry('src/other.ts', 'text'));
    const mainDoc = new Y.Doc();
    mainDoc.getText('content').insert(0, 'main\n');
    const otherDoc = new Y.Doc();
    otherDoc.getText('content').insert(0, 'other\n');
    peer.registry.register(room.roomId, roomDoc);
    peer.registry.register(mainId, mainDoc);
    peer.registry.register(otherId, otherDoc);
    assert.equal(await identity.api.setKeepAlive(identity.token, room.roomId, true), true);
    const stored = new StoredDocs(peer.client);
    for (const [docId, doc] of [
      [room.roomId, roomDoc],
      [mainId, mainDoc],
      [otherId, otherDoc],
    ] as const) {
      assert.equal(await stored.compact(docId, doc), true);
    }
    await waitFor(
      () => (store.docs.get(room.roomId)?.get(otherId)?.snapshot ?? null) !== null,
      'the relay to keep the snapshots',
    );

    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    assert.equal(session.isKeptRoom, true);
    const at = (path: string): vscode.Uri =>
      vscode.Uri.joinPath(session.rootUri, ...path.split('/'));
    const main = await vscode.workspace.openTextDocument(at('src/main.ts'));
    assert.equal(main.getText(), 'main\n');

    stored.dispose();
    peer.client.close();
    await waitFor(() => session.isHostAway, 'the guest to see the host leave');
    assert.equal((await vscode.workspace.fs.stat(at('src/main.ts'))).permissions, undefined);

    const before = storedUpdates(room.roomId, mainId);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(main.uri, new vscode.Position(0, 0), '// guest\n');
    assert.equal(await vscode.workspace.applyEdit(edit), true);
    await waitFor(
      () => storedUpdates(room.roomId, mainId) > before,
      'the relay to keep the guest edit',
    );

    const other = await vscode.workspace.openTextDocument(at('src/other.ts'));
    assert.equal(other.getText(), 'other\n');
    await assert.rejects(
      Promise.resolve(vscode.workspace.fs.createDirectory(at('fresh'))),
      (error: Error) => error.message.includes('host is away'),
    );
  });
});
