import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOSE_CODES, generateRoomKey, initCrypto } from '@coedit/protocol';
import { RoomClientError } from '@coedit/core';
import * as vscode from 'vscode';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import type { HostSession } from '../../src/session/hostSession.js';
import { showInviteQrCode } from '../../src/ui/inviteFlow.js';
import { parseInviteLink, type Invite } from '../../src/session/inviteLink.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  linkOf,
  type LocalRelay,
  type Peer,
  type PeerIdentity,
  signInPeer,
  startLocalRelay,
  waitFor,
} from './support.js';

const HOUR_MS = 60 * 60_000;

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
    .update('inviteExpiry', undefined, vscode.ConfigurationTarget.Global);
});

async function share(): Promise<HostSession> {
  const root = mkdtempSync(join(tmpdir(), 'coedit-invites-'));
  writeFileSync(join(root, 'notes.md'), '# Notes\n');
  const api = await coeditApi();
  api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
  return api.sessions.host(folderShareRequest(vscode.Uri.file(root)), relay.serverUrl);
}

function inviteOf(link: string): Invite {
  const invite = parseInviteLink(link);
  assert.ok(invite);
  return invite;
}

async function joinWith(invite: Invite, name: string): Promise<Peer> {
  const identity = await signInPeer(relay, name);
  return connectPeer(relay, identity, invite.roomId, invite.key, {
    kind: 'invite',
    inviteToken: invite.inviteToken,
  });
}

async function reconnect(identity: PeerIdentity, invite: Invite): Promise<Peer> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await connectPeer(relay, identity, invite.roomId, invite.key, {
        kind: 'invite',
        inviteToken: invite.inviteToken,
      });
    } catch (error) {
      const duplicate =
        error instanceof RoomClientError && error.close?.code === CLOSE_CODES.duplicateUser;
      if (!duplicate || attempt >= 40) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

async function refused(invite: Invite, name: string): Promise<void> {
  await assert.rejects(
    joinWith(invite, name),
    (error: unknown) =>
      error instanceof RoomClientError && error.close?.code === CLOSE_CODES.unauthorized,
  );
}

describe('invite links', () => {
  it('makes expiring links, revokes them, and keeps approved guests in the room', async () => {
    const host = await share();
    const first = inviteOf(linkOf(host));
    const kofiIdentity = await signInPeer(relay, 'Kofi');
    const kofi = await connectPeer(relay, kofiIdentity, first.roomId, first.key, {
      kind: 'invite',
      inviteToken: first.inviteToken,
    });

    const before = Date.now();
    const second = inviteOf(await host.createInvite('1h'));
    assert.notEqual(second.inviteToken, first.inviteToken);
    assert.equal(inviteOf(linkOf(host)).inviteToken, second.inviteToken);
    const newest = host.activeInvites[0];
    assert.ok(newest?.expiresAt);
    assert.ok(Math.abs(newest.expiresAt - (before + HOUR_MS)) < 60_000);
    assert.equal(host.currentInviteId, newest.inviteId);

    const firstId = host.activeInvites.find(
      (invite) => invite.inviteId !== newest.inviteId,
    )?.inviteId;
    assert.ok(firstId);
    assert.equal(await host.revokeInvites([firstId]), 1);
    await refused(first, 'Bea');

    kofi.client.close();
    const back = await reconnect(kofiIdentity, first);
    back.client.close();

    const ama = await joinWith(second, 'Ama');
    ama.client.close();

    assert.equal(await host.revokeInvites([newest.inviteId]), 1);
    assert.equal(host.inviteLink, null);
    assert.deepEqual(host.activeInvites, []);
    await refused(second, 'Esi');
  });

  it('starts a room with the configured link expiry', async () => {
    await vscode.workspace
      .getConfiguration('coedit')
      .update('inviteExpiry', 'never', vscode.ConfigurationTarget.Global);
    const host = await share();
    assert.equal(host.activeInvites.length, 1);
    assert.equal(host.activeInvites[0]?.expiresAt, null);
    const guest = await joinWith(inviteOf(linkOf(host)), 'Yaw');
    guest.client.close();
  });

  it('lets a guest stop waiting for the host', async () => {
    const api = await coeditApi();
    const key = generateRoomKey();
    const identity = await signInPeer(relay, 'Silent Host');
    const room = await identity.api.createRoom(identity.token);
    const host = await connectPeer(relay, identity, room.roomId, key, {
      kind: 'host',
      hostToken: room.hostToken,
    });
    const requests: string[] = [];
    const cancelled: string[] = [];
    host.client.onJoinRequest.on((request) => requests.push(request.userId));
    host.client.onJoinCancelled.on((userId) => cancelled.push(userId));
    const controller = new AbortController();
    const joining = api.sessions.join(
      {
        serverUrl: relay.serverUrl,
        roomId: room.roomId,
        inviteToken: room.invite.inviteToken,
        key,
      },
      {
        onWaitingForHost: () => {
          controller.abort();
        },
        signal: controller.signal,
      },
    );
    await assert.rejects(joining, (error: Error) => error.name === 'CancelledError');
    assert.equal(api.sessions.current, null);
    await waitFor(() => cancelled.length === 1, 'the host to hear the guest left');
    assert.deepEqual(cancelled, requests);
    host.client.close();
  });

  it('lets the host turn away everyone not on a list before they can ask to join', async () => {
    const host = await share();
    const invite = inviteOf(linkOf(host));
    await host.setRestriction({ githubLogins: ['someone-else'], emailDomains: ['example.com'] });
    assert.deepEqual(host.restriction, {
      githubLogins: ['someone-else'],
      emailDomains: ['example.com'],
    });
    const api = await coeditApi();
    assert.match(
      String(api.sidebar.session.current.find((row) => row.id === 'restriction')?.label),
      /Only someone-else, @example.com can ask to join/,
    );

    await assert.rejects(
      joinWith(invite, 'Bea'),
      (error: unknown) =>
        error instanceof RoomClientError && error.close?.code === CLOSE_CODES.notAllowed,
    );

    await host.setRestriction(null);
    const bea = await joinWith(invite, 'Bea');
    bea.client.close();
  });

  it('shows the invite link as a QR code without exposing it as text', async () => {
    const host = await share();
    const link = linkOf(host);
    const panel = await showInviteQrCode(host);
    assert.ok(panel);
    assert.match(panel.webview.html, /<svg/);
    assert.ok(!panel.webview.html.includes(link));
    panel.dispose();
  });
});
