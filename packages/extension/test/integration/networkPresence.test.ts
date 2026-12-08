import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_ORIGIN, Presence, readManifest, readRoomMeta } from '@coedit/core';
import { initCrypto } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { toRelativePosition } from '../../src/presence/positions.js';
import type { HostSession } from '../../src/session/hostSession.js';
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
  await vscode.workspace
    .getConfiguration('coedit')
    .update('lowDataMode', undefined, vscode.ConfigurationTarget.Global);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

interface Guest {
  readonly peer: Peer;
  readonly presence: Presence;
  readonly text: Y.Text;
  readonly fileId: string;
  readonly uri: vscode.Uri;
}

async function sharedRoom(): Promise<{ session: HostSession; guest: Guest }> {
  const api = await coeditApi();
  const root = mkdtempSync(join(tmpdir(), 'coedit-network-'));
  writeFileSync(join(root, 'app.ts'), 'export const app = 1;\n');
  api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
  const session = await api.sessions.host(
    folderShareRequest(vscode.Uri.file(root)),
    relay.serverUrl,
  );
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
  const fileId = [...readManifest(roomDoc)].find(([, entry]) => entry.path === 'app.ts')?.[0];
  assert.ok(fileId);
  const text = await openSharedDoc(
    peer,
    invite.roomId,
    readRoomMeta(roomDoc)?.hostUserId ?? '',
    fileId,
  );
  const presence = new Presence(
    roomDoc,
    identity.userId,
    {
      user: { id: identity.userId, name: 'Ama' },
      fileId,
      selections: [{ anchor: toRelativePosition(text, 0), head: toRelativePosition(text, 0) }],
      visible: null,
      following: null,
      typingAt: null,
      rttMs: 900,
    },
    {
      send: (payload, to) => {
        peer.client.send('awareness', invite.roomId, payload, to);
      },
    },
  );
  peer.client.onMessage.on((message) => {
    if (message.type === 'awareness') {
      presence.handleMessage(message.from, message.payload);
    }
  });
  return {
    session,
    guest: { peer, presence, text, fileId, uri: vscode.Uri.file(join(root, 'app.ts')) },
  };
}

describe('network and presence', () => {
  it('shows who has a file open, their connection quality and what they just typed', async () => {
    const api = await coeditApi();
    const { session, guest } = await sharedRoom();
    await waitFor(
      () => session.presence.people().some((person) => person.name === 'Ama'),
      'the guest in the participants list',
    );
    assert.equal(session.presence.people().find((person) => person.name === 'Ama')?.rttMs, 900);
    await waitFor(() => api.fileBadges.badgeAt(guest.uri) === 'A', 'the badge on app.ts');

    const document = await vscode.workspace.openTextDocument(guest.uri);
    await vscode.window.showTextDocument(document);
    await waitFor(
      () => guest.presence.participants().some((host) => host.state.visible !== null),
      'the host scroll position',
    );
    guest.text.doc?.transact(() => {
      guest.text.insert(0, '// tinted\n');
    }, LOCAL_ORIGIN);
    guest.peer.registry.flush();
    await waitFor(() => session.presence.recentChanges.active === 1, 'the change to be tinted');
    await waitFor(() => session.presence.recentChanges.active === 0, 'the tint to fade', 6_000);

    guest.presence.update({ fileId: null });
    await waitFor(() => api.fileBadges.badgeAt(guest.uri) === null, 'the badge to go');
    guest.presence.dispose();
    guest.peer.client.close();
  });

  it('stops sharing the scroll position in low-data mode', async () => {
    await vscode.workspace
      .getConfiguration('coedit')
      .update('lowDataMode', true, vscode.ConfigurationTarget.Global);
    const { guest } = await sharedRoom();
    const document = await vscode.workspace.openTextDocument(guest.uri);
    const editor = await vscode.window.showTextDocument(document);
    editor.selection = new vscode.Selection(0, 3, 0, 3);
    await waitFor(
      () => guest.presence.participants().some((host) => host.state.fileId === guest.fileId),
      'the host presence',
    );
    assert.ok(guest.presence.participants().every((host) => host.state.visible === null));
    guest.presence.dispose();
    guest.peer.client.close();
  });
});
