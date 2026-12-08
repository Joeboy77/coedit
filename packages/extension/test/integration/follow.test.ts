import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Presence, readManifest, readRoomMeta, type PresenceState } from '@coedit/core';
import { initCrypto } from '@coedit/protocol';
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

const LONG = Array.from({ length: 300 }, (_, index) => `line ${String(index)}`).join('\n');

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

async function openText(
  guest: Peer,
  roomId: string,
  roomDoc: Y.Doc,
  path: string,
): Promise<[string, Y.Text]> {
  const fileId = [...readManifest(roomDoc)].find(([, entry]) => entry.path === path)?.[0];
  const hostUserId = readRoomMeta(roomDoc)?.hostUserId;
  assert.ok(fileId, path);
  assert.ok(hostUserId);
  return [fileId, await openSharedDoc(guest, roomId, hostUserId, fileId)];
}

function lineStart(text: Y.Text, line: number): number {
  return text
    .toJSON()
    .split('\n')
    .slice(0, line)
    .reduce((total, current) => total + current.length + 1, 0);
}

describe('follow mode', () => {
  it('follows a participant across files and scrolling until you type', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-follow-'));
    writeFileSync(join(root, 'long.txt'), LONG);
    writeFileSync(join(root, 'short.txt'), 'short file\n');
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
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
    const [longId, longText] = await openText(guest, invite.roomId, roomDoc, 'long.txt');
    const [shortId, shortText] = await openText(guest, invite.roomId, roomDoc, 'short.txt');

    const view = (fileId: string, text: Y.Text, line: number): Partial<PresenceState> => {
      const start = lineStart(text, line);
      return {
        fileId,
        selections: [
          { anchor: toRelativePosition(text, start), head: toRelativePosition(text, start) },
        ],
        visible: {
          start: toRelativePosition(text, start),
          end: toRelativePosition(text, lineStart(text, line + 20)),
        },
      };
    };
    const presence = new Presence(
      roomDoc,
      identity.userId,
      {
        user: { id: identity.userId, name: 'Ama' },
        selections: [],
        following: null,
        typingAt: null,
        fileId: null,
        visible: null,
        ...view(longId, longText, 150),
      },
      {
        send: (payload, to) => {
          guest.client.send('awareness', invite.roomId, payload, to);
        },
      },
    );
    guest.client.onMessage.on((message) => {
      if (message.type === 'awareness') {
        presence.handleMessage(message.from, message.payload);
      }
    });
    await waitFor(
      () => session.presence.people().some((person) => person.userId === identity.userId),
      'the guest to appear',
    );

    const topLine = (): number | undefined =>
      vscode.window.activeTextEditor?.visibleRanges[0]?.start.line;
    const nearTop = (line: number): boolean => {
      const top = topLine();
      return top !== undefined && top <= line && line - top <= 10;
    };
    const activePath = (): string | undefined =>
      vscode.window.activeTextEditor?.document.uri.path.split('/').pop();

    await vscode.commands.executeCommand('coedit.follow', identity.userId);
    assert.equal(session.presence.follow.following, identity.userId);
    assert.equal(api.followStatus.text, '$(eye) Following Ama');
    await waitFor(() => activePath() === 'long.txt' && nearTop(150), 'the host to show line 150');
    await waitFor(
      () => presence.participants().some((host) => host.state.following === identity.userId),
      'the guest to see that the host follows them',
    );
    assert.ok(
      session.presence.people().find((person) => person.userId === identity.userId)?.followedByYou,
    );

    presence.update(view(longId, longText, 40));
    await waitFor(() => nearTop(40), 'the host to scroll with the guest');
    presence.update(view(shortId, shortText, 0));
    await waitFor(() => activePath() === 'short.txt', 'the host to switch files with the guest');
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(session.presence.follow.following, identity.userId);

    const editor = vscode.window.activeTextEditor;
    assert.ok(editor);
    await editor.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), 'x');
    });
    await waitFor(() => session.presence.follow.following === null, 'typing to stop following');
    assert.equal(api.followStatus.text, null);
    await waitFor(
      () => presence.participants().every((host) => host.state.following === null),
      'the guest to see the host stop following',
    );

    presence.update({ following: session.presence.people()[0]?.userId ?? null });
    await waitFor(
      () =>
        session.presence.people().find((person) => person.userId === identity.userId)
          ?.followsYou === true,
      'the host to see the guest following them',
    );
    presence.dispose();
    guest.client.close();
  });

  it('stops following when the participant leaves', async () => {
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-follow-'));
    writeFileSync(join(root, 'a.txt'), 'a\n');
    api.setApprovals(answerJoinsWith({ accept: true, role: 'viewer' }));
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const invite = parseInviteLink(linkOf(session));
    assert.ok(invite);
    const identity = await signInPeer(relay, 'Yaw');
    const guest = await connectPeer(relay, identity, invite.roomId, invite.key, {
      kind: 'invite',
      inviteToken: invite.inviteToken,
    });
    const roomDoc = new Y.Doc();
    guest.registry.register(invite.roomId, roomDoc);
    await guest.registry.whenSynced(invite.roomId);
    const presence = new Presence(
      roomDoc,
      identity.userId,
      {
        user: { id: identity.userId, name: 'Yaw' },
        fileId: null,
        selections: [],
        visible: null,
        following: null,
        typingAt: null,
      },
      {
        send: (payload, to) => {
          guest.client.send('awareness', invite.roomId, payload, to);
        },
      },
    );
    await waitFor(
      () => session.presence.people().some((person) => person.userId === identity.userId),
      'the guest to appear',
    );
    const summons: string[] = [];
    guest.client.onMessage.on((message) => {
      if (message.type === 'follow-me') {
        summons.push(message.from);
      }
    });
    await vscode.commands.executeCommand('coedit.bringEveryoneHere');
    await waitFor(() => summons.length === 1, 'the guest to be asked to follow the host');
    assert.equal(summons[0], session.presence.people()[0]?.userId);
    assert.ok(session.presence.follow.follow(identity.userId));
    assert.equal(session.presence.follow.follow('nobody'), false);
    presence.dispose();
    guest.client.close();
    await waitFor(() => session.presence.follow.following === null, 'following to stop');
  });
});
