import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeHistory,
  encodeHistoryRecord,
  HistoryReplay,
  LOCAL_ORIGIN,
  readManifest,
  readRoomMeta,
  writeManifestEntry,
  writeRoomMeta,
} from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { HistorySharer, requestHistory } from '../../src/history/historyShare.js';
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
  signInPeer,
  startLocalRelay,
  waitFor,
} from './support.js';

const SECRET = 'COEDIT-HISTORY-SECRET-5d1e';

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
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

describe('session history', () => {
  it('records who changed what, replays it exactly, shares it on request and can be stopped and deleted', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-history-'));
    writeFileSync(join(root, 'app.ts'), 'export const app = 1;\n');
    writeFileSync(join(root, '.env'), `TOKEN=${SECRET}\n`);
    const approvals = answerJoinsWith({ accept: true, role: 'editor' }, false, true, null, true);
    api.setApprovals(approvals);
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    assert.equal(session.recording, true);
    assert.equal(api.recordingStatus.visible, true);

    const invite = parseInviteLink(linkOf(session));
    assert.ok(invite);
    const identity = await signInPeer(relay, 'Ama');
    const guest = await connectPeer(relay, identity, invite.roomId, invite.key, {
      kind: 'invite',
      inviteToken: invite.inviteToken,
    });
    const roomDoc = new Y.Doc();
    guest.registry.register(invite.roomId, roomDoc);
    await guest.registry.whenSynced(invite.roomId);
    assert.equal(readRoomMeta(roomDoc)?.recording, true);
    const hostUserId = readRoomMeta(roomDoc)?.hostUserId ?? '';
    const appId = [...readManifest(roomDoc)].find(([, entry]) => entry.path === 'app.ts')?.[0];
    assert.ok(appId);
    const guestText = await openSharedDoc(guest, invite.roomId, hostUserId, appId);

    const uri = vscode.Uri.file(join(root, 'app.ts'));
    const document = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(document);
    guestText.doc?.transact(() => {
      guestText.insert(0, '// from Ama\n');
    }, LOCAL_ORIGIN);
    guest.registry.flush();
    await waitFor(() => document.getText().startsWith('// from Ama\n'), 'the guest edit');
    assert.ok(
      await editor.edit((edit) => {
        edit.insert(document.positionAt(document.getText().length), 'export const host = 2;\n');
      }),
    );
    await waitFor(() => guestText.toJSON().endsWith('host = 2;\n'), 'the host edit at the guest');

    const replay = new HistoryReplay(decodeHistory(await session.loadHistory()));
    const file = replay.files().find((candidate) => candidate.path === 'app.ts');
    assert.ok(file);
    const last = replay.frame(file.docId, file.steps.length - 1);
    assert.equal(last.text, document.getText());
    assert.deepEqual(
      last.runs.map((run) => [
        run.userId === null ? 'original' : replay.nameOf(run.userId),
        run.text,
      ]),
      [
        ['Ama', '// from Ama\n'],
        ['original', 'export const app = 1;\n'],
        [replay.nameOf(hostUserId), 'export const host = 2;\n'],
      ],
    );
    assert.equal(replay.frame(file.docId, 0).text, 'export const app = 1;\n');
    const ama = replay.contributions().find((person) => person.userId === identity.userId);
    assert.equal(ama?.name, 'Ama');
    assert.equal(ama.linesAdded, 1);
    assert.deepEqual(ama.files, ['app.ts']);

    await vscode.commands.executeCommand(COMMAND_IDS.openHistory);
    assert.equal(api.historyPanels.lastShown?.title, 'Session History');
    assert.ok(api.historyPanels.lastShown.people.some((person) => person.name === 'Ama'));

    const shared = await requestHistory(invite.roomId, hostUserId, guest.client).result;
    assert.deepEqual(approvals.historyShares, ['Ama']);
    assert.ok(decodeHistory(shared).length >= 4);
    const everything = await session.loadHistory();
    assert.equal(everything.includes(SECRET), false);
    assert.equal(shared.includes(SECRET), false);

    await vscode.commands.executeCommand(COMMAND_IDS.toggleRecording);
    assert.equal(session.recording, false);
    await waitFor(
      () => readRoomMeta(roomDoc)?.recording === false,
      'the guest to see recording stop',
    );
    assert.equal(api.recordingStatus.visible, false);
    const before = decodeHistory(await session.loadHistory()).length;
    guestText.doc?.transact(() => {
      guestText.insert(0, '// unrecorded\n');
    }, LOCAL_ORIGIN);
    guest.registry.flush();
    await waitFor(() => document.getText().startsWith('// unrecorded\n'), 'the unrecorded edit');
    assert.equal(decodeHistory(await session.loadHistory()).length, before);

    await session.deleteHistory();
    assert.equal(await api.historyStore.read(invite.roomId), null);
    guest.client.close();
  });

  it('shows a VS Code guest the recording and lets them ask for the history', async function () {
    this.timeout(30_000);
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
      recording: true,
    });
    writeManifestEntry(roomDoc, fileId, {
      path: 'notes.md',
      kind: 'text',
      size: 6,
      readOnly: false,
      protected: false,
    });
    const fileDoc = new Y.Doc();
    fileDoc.getText('content').insert(0, 'notes\n');
    host.registry.register(room.roomId, roomDoc);
    host.registry.register(fileId, fileDoc);
    const history = [
      encodeHistoryRecord({ kind: 'room', ts: 1, roomId: room.roomId, label: 'notes.md' }),
      encodeHistoryRecord({ kind: 'file', ts: 1, fileId, path: 'notes.md' }),
      encodeHistoryRecord({
        kind: 'base',
        ts: 1,
        docId: fileId,
        update: Y.encodeStateAsUpdate(fileDoc),
      }),
    ].join('\n');
    const sharer = new HistorySharer(room.roomId, host.client, {
      recording: () => true,
      size: () => Promise.resolve(history.length),
      text: () => Promise.resolve(history),
      confirm: () => Promise.resolve(true),
    });

    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    await guestDocument(session);
    assert.equal(api.recordingStatus.visible, true);
    await vscode.commands.executeCommand(COMMAND_IDS.openHistory);
    assert.deepEqual(
      api.historyPanels.lastShown?.files.map((file) => file.path),
      ['notes.md'],
    );

    writeRoomMeta(roomDoc, {
      ...(readRoomMeta(roomDoc) ?? {
        protocolVersion: 1,
        hostUserId: identity.userId,
        createdAt: 0,
        keepAlive: false,
        scopeKind: 'file',
      }),
      recording: false,
    });
    host.registry.flush();
    await waitFor(() => !api.recordingStatus.visible, 'the indicator to disappear');

    sharer.dispose();
    host.client.close();
    await waitFor(() => api.sessions.current === null, 'the session to end');
  });
});
