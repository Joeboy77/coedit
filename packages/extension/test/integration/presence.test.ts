import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Presence, readManifest, type Participant } from '@coedit/core';
import { initCrypto } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { toAbsoluteIndex, toRelativePosition } from '../../src/presence/positions.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  linkOf,
  type LocalRelay,
  shareOf,
  signInPeer,
  startLocalRelay,
  waitFor,
} from './support.js';

const INITIAL = 'line one\nline two\nline three\n';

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

describe('presence', () => {
  it('shows a guest in the participants list and exchanges cursors', async () => {
    const api = await coeditApi();
    const directory = mkdtempSync(join(tmpdir(), 'coedit-presence-'));
    const path = join(directory, 'cursors.txt');
    writeFileSync(path, INITIAL);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
    const editor = await vscode.window.showTextDocument(document);
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const session = await api.sessions.host(shareOf(document), relay.serverUrl);
    const code = parseInviteLink(linkOf(session));
    assert.ok(code);
    assert.equal(api.statusBar.text, '$(live-share) CoEdit: 1');

    const identity = await signInPeer(relay, 'Remote Guest');
    const guest = await connectPeer(relay, identity, code.roomId, code.key, {
      kind: 'invite',
      inviteToken: code.inviteToken,
    });
    const roomDoc = new Y.Doc();
    guest.registry.register(code.roomId, roomDoc);
    await guest.registry.whenSynced(code.roomId);
    const [fileId] = [...readManifest(roomDoc)][0] ?? [];
    assert.ok(fileId);
    const fileDoc = new Y.Doc();
    guest.registry.register(fileId, fileDoc);
    await guest.registry.whenSynced(fileId);
    const guestText = fileDoc.getText('content');

    const guestPresence = new Presence(
      roomDoc,
      identity.userId,
      {
        user: { id: identity.userId, name: 'Remote Guest' },
        fileId,
        selections: [
          { anchor: toRelativePosition(guestText, 14), head: toRelativePosition(guestText, 14) },
        ],
        visible: null,
        following: null,
        typingAt: null,
      },
      {
        send: (payload, to) => {
          guest.client.send('awareness', code.roomId, payload, to);
        },
      },
    );
    guest.client.onMessage.on((message) => {
      if (message.type === 'awareness') {
        guestPresence.handleMessage(message.from, message.payload);
      }
    });

    await waitFor(
      () => session.presence.people().some((person) => person.name === 'Remote Guest'),
      'the guest in the participants list',
    );
    const guestPerson = session.presence.people().find((person) => !person.isSelf);
    assert.equal(guestPerson?.filePath, 'cursors.txt');
    assert.equal(guestPerson.role, 'editor');
    assert.equal(session.presence.people()[0]?.role, 'host');
    assert.equal(api.statusBar.text, '$(live-share) CoEdit: 2');

    const hostHead = (): number | null => {
      const host: Participant | undefined = guestPresence.participants()[0];
      const range = host?.state.selections[0];
      return range === undefined ? null : toAbsoluteIndex(guestText, range.head);
    };
    editor.selection = new vscode.Selection(document.positionAt(5), document.positionAt(5));
    await waitFor(() => hostHead() === 5, 'the host cursor at the guest');

    await vscode.commands.executeCommand('coedit.jumpToParticipant', identity.userId);
    const active = vscode.window.activeTextEditor;
    assert.equal(active?.document.offsetAt(active.selection.active), 14);

    guestPresence.dispose();
    guest.client.close();
    await waitFor(() => session.presence.people().length === 1, 'the guest to leave the list');
    assert.equal(api.statusBar.text, '$(live-share) CoEdit: 1');
  });
});
