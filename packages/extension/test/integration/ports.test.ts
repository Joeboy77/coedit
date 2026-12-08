import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRoomMeta, writeManifestEntry, writeRoomMeta } from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { PortGuest } from '../../src/ports/portGuest.js';
import { PortHost } from '../../src/ports/portHost.js';
import { localAddress } from '../../src/ports/portText.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  guestDocument,
  hostPeer,
  linkOf,
  type LocalRelay,
  signInPeer,
  startLocalRelay,
  waitFor,
} from './support.js';

let relay: LocalRelay;
let web: Server;
let webPort = 0;

before(async () => {
  await initCrypto();
  relay = await startLocalRelay();
  web = createServer((request, response) => {
    response.setHeader('content-type', 'text/plain');
    response.end(`hello from the host ${request.url ?? ''}`);
  });
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
  const address = web.address();
  webPort = typeof address === 'object' && address !== null ? address.port : 0;
});

after(async () => {
  web.close();
  await relay.server.close();
});

afterEach(async () => {
  const api = await coeditApi();
  api.sessions.end();
  api.setApprovals(null);
});

describe('port sharing', () => {
  it('lets a guest open a web server the VS Code host shares', async () => {
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-ports-'));
    writeFileSync(join(root, 'index.ts'), 'export {};\n');
    api.setApprovals(answerJoinsWith({ accept: true, role: 'viewer' }));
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
    const guest = new PortGuest({
      roomId: invite.roomId,
      roomDoc,
      hostUserId: readRoomMeta(roomDoc)?.hostUserId ?? '',
      client: peer.client,
    });

    session.ports.share(webPort, 'web');
    await waitFor(() => guest.shared().length === 1, 'the guest to see the port');
    const localPort = await guest.open(webPort);
    const response = await fetch(`${localAddress(localPort)}/page`);
    assert.equal(await response.text(), 'hello from the host /page');

    session.ports.unshare(webPort);
    await waitFor(() => guest.forwarded().length === 0, 'the guest port to close');
    guest.dispose();
    peer.client.close();
  });

  it('opens a port a headless host shares on the VS Code guest', async function () {
    this.timeout(30_000);
    const api = await coeditApi();
    const key = generateRoomKey();
    const { peer: host, room, identity } = await hostPeer(relay, 'Headless Host', key);
    const roomDoc = new Y.Doc();
    writeRoomMeta(roomDoc, {
      protocolVersion: PROTOCOL_VERSION,
      hostUserId: identity.userId,
      createdAt: Date.now(),
      keepAlive: false,
      scopeKind: 'file',
    });
    const fileId = randomId();
    writeManifestEntry(roomDoc, fileId, {
      path: 'a.md',
      kind: 'text',
      size: 2,
      readOnly: false,
      protected: false,
    });
    const fileDoc = new Y.Doc();
    fileDoc.getText('content').insert(0, 'a\n');
    host.registry.register(room.roomId, roomDoc);
    host.registry.register(fileId, fileDoc);
    const ports = new PortHost({ roomId: room.roomId, roomDoc, client: host.client });
    ports.share(webPort, 'api');
    host.registry.flush();

    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    await guestDocument(session);
    await waitFor(() => session.ports.shared().length === 1, 'the shared port at the guest');
    const localPort = await session.ports.open(webPort);
    assert.equal(await (await fetch(localAddress(localPort))).text(), 'hello from the host /');

    ports.dispose();
    host.client.close();
    await waitFor(() => api.sessions.current === null, 'the session to end');
  });
});
