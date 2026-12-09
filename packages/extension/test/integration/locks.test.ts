import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeFilePayload,
  encodeFilePayload,
  LOCAL_ORIGIN,
  readLocks,
  readManifest,
  readRoomMeta,
  type FilePayload,
} from '@coedit/core';
import { initCrypto, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { toRelativePosition } from '../../src/presence/positions.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  linkOf,
  type LocalRelay,
  openSharedDoc,
  type Peer,
  signInPeer,
  startLocalRelay,
  waitFor,
} from './support.js';

const APP = 'function a() {\n  return 1;\n}\nfunction b() {\n  return 2;\n}\n';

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

interface Guest {
  readonly peer: Peer;
  readonly roomDoc: Y.Doc;
  readonly text: Y.Text;
  lock(operation: FilePayload<'lock-op'>['operation']): Promise<FilePayload<'lock-result'>>;
  type(index: number, content: string): void;
}

async function joinAs(link: string, name: string): Promise<Guest> {
  const invite = parseInviteLink(link);
  assert.ok(invite);
  const identity = await signInPeer(relay, name);
  const peer = await connectPeer(relay, identity, invite.roomId, invite.key, {
    kind: 'invite',
    inviteToken: invite.inviteToken,
  });
  const roomDoc = new Y.Doc();
  peer.registry.register(invite.roomId, roomDoc);
  await peer.registry.whenSynced(invite.roomId);
  const hostUserId = readRoomMeta(roomDoc)?.hostUserId ?? '';
  const appId = [...readManifest(roomDoc)].find(([, entry]) => entry.path === 'app.ts')?.[0];
  assert.ok(appId);
  const text = await openSharedDoc(peer, invite.roomId, hostUserId, appId);
  const results = new Map<string, FilePayload<'lock-result'>>();
  peer.client.onMessage.on((message) => {
    if (message.type === 'lock-result') {
      const payload = decodeFilePayload('lock-result', message.payload);
      if (payload !== null) {
        results.set(payload.requestId, payload);
      }
    }
  });
  return {
    peer,
    roomDoc,
    text,
    lock: async (operation) => {
      const requestId = randomId();
      peer.client.send(
        'lock-op',
        invite.roomId,
        encodeFilePayload('lock-op', { requestId, operation }),
        hostUserId,
      );
      await waitFor(() => results.has(requestId), 'the host to answer the lock request');
      const result = results.get(requestId);
      assert.ok(result);
      return result;
    },
    type: (index, content) => {
      text.doc?.transact(() => {
        text.insert(index, content);
      }, LOCAL_ORIGIN);
      peer.registry.flush();
    },
  };
}

describe('line locks', () => {
  it('keeps everyone else out of locked lines, even a guest that ignores locks', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-locks-'));
    writeFileSync(join(root, 'app.ts'), APP);
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const uri = vscode.Uri.file(join(root, 'app.ts'));
    const document = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(document);
    const ama = await joinAs(linkOf(session), 'Ama');
    await waitFor(() => session.texts.at(uri) !== null, 'the file to be shared');

    const functionB = APP.indexOf('function b');
    const locked = await ama.lock({
      kind: 'add',
      fileId: session.texts.at(uri)?.fileId ?? '',
      start: toRelativePosition(ama.text, functionB),
      end: toRelativePosition(ama.text, APP.length, -1),
      minutes: 30,
    });
    assert.equal(locked.ok, true);
    await waitFor(() => api.locks.locksAt(uri).length === 1, 'the host to show the lock');
    const shown = api.locks.locksAt(uri)[0];
    assert.equal(shown?.range.start.line, 3);
    assert.equal(shown.range.end.line, 5);
    assert.match(shown.label, /^Locked by Ama until /);

    await editor.edit((edit) => {
      edit.insert(new vscode.Position(4, 9), '9');
    });
    await waitFor(() => document.getText() === APP, 'the host editor to refuse the typing');
    await editor.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), '// top\n');
    });
    const withTop = `// top\n${APP}`;
    await waitFor(() => ama.text.toJSON() === withTop, 'the guest to get the allowed edit');

    const hostLock = await api.locks.lockLines(uri, new vscode.Range(1, 0, 3, 0), 15);
    await waitFor(() => readLocks(ama.roomDoc).size === 2, 'the guest to see both locks');
    ama.type(withTop.indexOf('1;'), '4');
    await waitFor(
      () => ama.text.toJSON() === withTop && document.getText() === withTop,
      'the host to revert the edit inside its lock',
    );
    ama.type(withTop.indexOf('2;'), '4');
    const owned = withTop.replace('2;', '42;');
    await waitFor(
      () => document.getText() === owned && ama.text.toJSON() === owned,
      'the owner to edit inside their own lock',
    );

    ama.peer.client.close();
    await waitFor(
      () =>
        api.locks
          .locksAt(uri)
          .map((item) => item.lockId)
          .join() === hostLock,
      'the guest lock to end when they leave',
    );
    await api.locks.release(hostLock);
    await waitFor(() => api.locks.locksAt(uri).length === 0, 'the host to release its lock');
  });

  it('lets the host release a guest’s lock and refuses overlapping locks', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-locks-'));
    writeFileSync(join(root, 'app.ts'), APP);
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const uri = vscode.Uri.file(join(root, 'app.ts'));
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
    const kofi = await joinAs(linkOf(session), 'Kofi');
    await waitFor(() => session.texts.at(uri) !== null, 'the file to be shared');
    const fileId = session.texts.at(uri)?.fileId ?? '';
    const whole = {
      kind: 'add' as const,
      fileId,
      start: toRelativePosition(kofi.text, 0),
      end: toRelativePosition(kofi.text, APP.length, -1),
      minutes: 15,
    };
    const first = await kofi.lock(whole);
    assert.equal(first.ok, true);
    assert.equal((await kofi.lock(whole)).ok, false);
    await waitFor(() => api.locks.locksAt(uri).length === 1, 'the host to show the lock');
    await assert.rejects(
      api.locks.lockLines(uri, new vscode.Range(0, 0, 0, 0), 15),
      /already locked/,
    );
    assert.ok(first.ok);
    await api.locks.release(first.lockId);
    await waitFor(() => readLocks(kofi.roomDoc).size === 0, 'the guest to see the release');
    kofi.peer.client.close();
  });
});
