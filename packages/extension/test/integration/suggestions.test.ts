import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  encodeFilePayload,
  LOCAL_ORIGIN,
  readManifest,
  readRoomMeta,
  readSuggesters,
  readSuggestions,
  writeManifestEntry,
  writeRoomMeta,
} from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { toRelativePosition } from '../../src/presence/positions.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import { HostSuggestions } from '../../src/suggestions/suggestionService.js';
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

const APP = 'export const answer = 41;\nexport const name = "coedit";\n';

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

describe('suggestion mode', () => {
  it('keeps a suggesting guest out of the host files, even one that ignores the mode, and applies accepted suggestions exactly', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-suggest-'));
    writeFileSync(join(root, 'app.ts'), APP);
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor', suggest: true }));
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const uri = vscode.Uri.file(join(root, 'app.ts'));
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document);

    const invite = parseInviteLink(linkOf(session));
    assert.ok(invite);
    const identity = await signInPeer(relay, 'Ama');
    const peer = await connectPeer(relay, identity, invite.roomId, invite.key, {
      kind: 'invite',
      inviteToken: invite.inviteToken,
    });
    const roomDoc = new Y.Doc();
    peer.registry.register(invite.roomId, roomDoc);
    await peer.registry.whenSynced(invite.roomId);
    await waitFor(() => readSuggesters(roomDoc).has(identity.userId), 'Ama to be suggesting');
    assert.equal(peer.client.role, 'viewer');
    const hostUserId = readRoomMeta(roomDoc)?.hostUserId ?? '';
    const fileId = [...readManifest(roomDoc)].find(([, entry]) => entry.path === 'app.ts')?.[0];
    assert.ok(fileId);
    const text = await openSharedDoc(peer, invite.roomId, hostUserId, fileId);

    text.doc?.transact(() => {
      text.insert(0, '// sneaky\n');
    }, LOCAL_ORIGIN);
    peer.registry.flush();

    const at = APP.indexOf('41');
    const start = toRelativePosition(text, at + '// sneaky\n'.length);
    peer.client.send(
      'suggest-op',
      invite.roomId,
      encodeFilePayload('suggest-op', {
        requestId: 'set1',
        operation: {
          kind: 'set',
          fileId,
          suggestions: [
            {
              id: 'answer',
              start,
              end: toRelativePosition(text, at + '// sneaky\n'.length + 2, -1),
              insert: '42',
              original: '41',
            },
          ],
        },
      }),
      hostUserId,
    );
    await waitFor(
      () => api.suggestions.suggestionsAt(uri).length === 1,
      'the host to show the suggestion',
    );
    assert.equal(document.getText(), APP);
    const shown = api.suggestions.suggestionsAt(uri)[0];
    assert.equal(shown?.suggestion.name, 'Ama');
    assert.equal(shown.range.start.line, 0);
    assert.equal(shown.range.start.character, at);
    assert.equal(shown.stale, false);

    await vscode.commands.executeCommand(COMMAND_IDS.acceptSuggestion, 'answer');
    const expected = APP.replace('41', '42');
    await waitFor(() => document.getText() === expected, 'the accepted suggestion to land');
    await waitFor(() => readSuggestions(roomDoc).size === 0, 'the suggestion to close');
    await waitFor(
      () => text.toJSON() === `// sneaky\n${expected}`,
      'the guest to receive the accepted change',
    );
    assert.equal(document.getText(), expected);
    peer.client.close();
  });

  it('lets a VS Code guest suggest by typing, and shows the result once the host decides', async function () {
    this.timeout(60_000);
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
      scopeKind: 'folder',
    });
    writeManifestEntry(roomDoc, fileId, {
      path: 'app.ts',
      kind: 'text',
      size: APP.length,
      readOnly: false,
      protected: false,
    });
    const fileDoc = new Y.Doc();
    const hostText = fileDoc.getText('content');
    hostText.insert(0, APP);
    host.registry.register(room.roomId, roomDoc);
    host.registry.register(fileId, fileDoc);
    const hostSuggestions = new HostSuggestions({
      roomId: room.roomId,
      roomDoc,
      client: host.client,
      userId: identity.userId,
      displayName: 'Headless Host',
      textOf: (id) => (id === fileId ? hostText : null),
      load: (id) => Promise.resolve(id === fileId ? hostText : null),
      setRole: (userId, role) => {
        host.client.sendControl('role-set', { userId, role });
      },
      credit: () => undefined,
      flush: () => {
        host.registry.flush();
      },
    });

    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    const document = await guestDocument(session);
    const editor = await vscode.window.showTextDocument(document);
    const guestId = [...host.client.participants.keys()].find((id) => id !== identity.userId);
    assert.ok(guestId);
    hostSuggestions.setSuggesting(guestId, true);
    await waitFor(
      () => session.suggestions.suggesting && session.ownRole === 'viewer',
      'the guest to switch to suggesting',
    );
    await waitFor(() => session.suggestions.draftOf(fileId) !== null, 'the draft to open');

    const at = document.positionAt(APP.indexOf('41'));
    assert.ok(
      await editor.edit((edit) => {
        edit.replace(new vscode.Range(at, at.translate(0, 2)), '42');
      }),
    );
    await waitFor(
      () => [...hostSuggestions.suggestions().values()].some((item) => item.insert === '2'),
      'the host to receive the suggestion',
    );
    assert.equal(hostText.toJSON(), APP);
    assert.equal(document.getText(), APP.replace('41', '42'));

    const top = new vscode.Position(0, 0);
    assert.ok(
      await editor.edit((edit) => {
        edit.insert(top, '// note\n');
      }),
    );
    await waitFor(() => hostSuggestions.suggestions().size === 2, 'the second suggestion');
    const ids = [...hostSuggestions.suggestions()];
    const answer = ids.find(([, item]) => item.insert === '2')?.[0];
    const note = ids.find(([, item]) => item.insert === '// note\n')?.[0];
    assert.ok(answer !== undefined && note !== undefined);

    hostText.insert(hostText.length, 'export const more = true;\n');
    host.registry.flush();
    const withMore = `${APP}export const more = true;\n`;
    await waitFor(
      () => document.getText() === `// note\n${withMore.replace('41', '42')}`,
      'the guest to see the host edit around its suggestions',
    );

    assert.deepEqual(await hostSuggestions.request({ kind: 'accept', ids: [answer] }), {
      ok: true,
      ids: [answer],
    });
    host.registry.flush();
    assert.deepEqual(await hostSuggestions.request({ kind: 'reject', ids: [note] }), {
      ok: true,
      ids: [note],
    });
    host.registry.flush();
    const accepted = withMore.replace('41', '42');
    await waitFor(
      () =>
        document.getText() === accepted && session.suggestions.draftOf(fileId)?.list().length === 0,
      'the guest editor to show only the accepted change',
    );
    assert.equal(hostText.toJSON(), accepted);

    await assert.rejects(
      Promise.resolve(
        vscode.workspace.fs.writeFile(
          vscode.Uri.joinPath(session.rootUri, 'new.ts'),
          new TextEncoder().encode('x'),
        ),
      ),
      /suggesting changes/,
    );

    hostSuggestions.setSuggesting(guestId, false);
    await waitFor(
      () => !session.suggestions.suggesting && session.ownRole === 'editor',
      'the guest to edit directly again',
    );
    assert.ok(
      await editor.edit((edit) => {
        edit.insert(document.positionAt(document.getText().length), '// done\n');
      }),
    );
    await waitFor(
      () => hostText.toJSON() === `${accepted}// done\n`,
      'direct edits to reach the host again',
    );
    hostSuggestions.dispose();
    host.client.close();
  });
});
