import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_ORIGIN, readManifest, type HttpFetch } from '@coedit/core';
import { encodeRoomKey, generateDeviceKeyPair, initCrypto } from '@coedit/protocol';
import { browserFetch, browserSocket, WebGuest } from '@coedit/web/guest';
import * as vscode from 'vscode';
import * as Y from 'yjs';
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

const INITIAL = 'function total(items) {\n  return items.length;\n}\n';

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

async function typeAt(document: vscode.TextDocument, offset: number, text: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const editor = await vscode.window.showTextDocument(document);
    const applied = await editor.edit((builder) => {
      builder.insert(document.positionAt(offset), text);
    });
    if (applied) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('VS Code did not accept the edit.');
}

describe('a guest in the browser', () => {
  it('edits the same file as a VS Code host and guest without losing edits or seeing the key', async () => {
    const api = await coeditApi();
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const directory = mkdtempSync(join(tmpdir(), 'coedit-browser-'));
    writeFileSync(join(directory, 'total.js'), INITIAL);
    const document = await vscode.workspace.openTextDocument(
      vscode.Uri.file(join(directory, 'total.js')),
    );
    const session = await api.sessions.host(shareOf(document), relay.serverUrl);
    const invite = parseInviteLink(linkOf(session));
    assert.ok(invite);

    const sent: string[] = [];
    const recordingFetch: HttpFetch = (url, request) => {
      sent.push(`${url}\n${JSON.stringify(request.headers)}\n${request.body ?? ''}`);
      return browserFetch(url, request);
    };
    const browser = await WebGuest.join({
      invite,
      name: 'Browser Guest',
      keys: generateDeviceKeyPair(),
      fetch: recordingFetch,
      connect: browserSocket,
      clientVersion: 'web-integration',
    });
    const peerIdentity = await signInPeer(relay, 'VS Code Guest');
    const peer = await connectPeer(relay, peerIdentity, invite.roomId, invite.key, {
      kind: 'invite',
      inviteToken: invite.inviteToken,
    });
    try {
      const [fileId] = [...browser.files().keys()];
      assert.ok(fileId);
      assert.equal(browser.files().get(fileId)?.path, 'total.js');
      const browserText = await browser.openText(fileId);
      assert.equal(browserText.toJSON(), INITIAL);

      const roomDoc = new Y.Doc();
      peer.registry.register(invite.roomId, roomDoc);
      await peer.registry.whenSynced(invite.roomId);
      assert.ok(readManifest(roomDoc).has(fileId));
      const peerDoc = new Y.Doc();
      peer.registry.register(fileId, peerDoc);
      await peer.registry.whenSynced(fileId);
      const peerText = peerDoc.getText('content');

      browserText.doc?.transact(() => {
        browserText.insert(0, '// browser\n');
      });
      peerDoc.transact(() => {
        peerText.insert(peerText.length, '// vscode guest\n');
      }, LOCAL_ORIGIN);
      await typeAt(document, INITIAL.indexOf('items.length'), 'Array.from(');

      const everyone = (): string[] => [
        document.getText(),
        browserText.toJSON(),
        peerText.toJSON(),
      ];
      await waitFor(
        () =>
          new Set(everyone()).size === 1 &&
          ['// browser\n', '// vscode guest\n', 'Array.from('].every((part) =>
            document.getText().includes(part),
          ),
        'all three edits to reach everyone',
      );
      assert.equal(
        document.getText(),
        '// browser\nfunction total(items) {\n  return Array.from(items.length;\n}\n// vscode guest\n',
      );
      assert.ok(browser.people().some((person) => person.name === 'VS Code Guest'));

      const key = encodeRoomKey(invite.key);
      assert.ok(sent.length > 0);
      assert.ok(sent.every((request) => !request.includes(key)));
      assert.ok(relay.logLines.every((line) => !line.includes(key)));
    } finally {
      browser.leave();
      peer.client.close();
    }
  });
});
