import * as assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  encodeFilePayload,
  LOCAL_ORIGIN,
  readManifest,
  readRoomMeta,
  type FsOperation,
} from '@coedit/core';
import { initCrypto, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { toRelativePosition } from '../../src/presence/positions.js';
import type { HostSession } from '../../src/session/hostSession.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import { COMMAND_IDS } from '../../src/ui/commandIds.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  linkOf,
  openSharedDoc,
  signInPeer,
  startLocalRelay,
  waitFor,
  type LocalRelay,
  type Peer,
} from './support.js';

const APP = 'export const answer = 41;\nexport const name = "coedit";\n';
const SECRET = 'sk_live_9f8e7d6c5b4a39281706';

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
  readonly roomId: string;
  readonly hostUserId: string;
}

async function joinAs(session: HostSession, name: string): Promise<Guest> {
  const invite = parseInviteLink(linkOf(session));
  assert.ok(invite);
  const peer = await connectPeer(relay, await signInPeer(relay, name), invite.roomId, invite.key, {
    kind: 'invite',
    inviteToken: invite.inviteToken,
  });
  const roomDoc = new Y.Doc();
  peer.registry.register(invite.roomId, roomDoc);
  await peer.registry.whenSynced(invite.roomId);
  return {
    peer,
    roomDoc,
    roomId: invite.roomId,
    hostUserId: readRoomMeta(roomDoc)?.hostUserId ?? '',
  };
}

function fileIdOf(guest: Guest, path: string): string {
  return [...readManifest(guest.roomDoc)].find(([, entry]) => entry.path === path)?.[0] ?? '';
}

function changeFiles(guest: Guest, operation: FsOperation): void {
  guest.peer.client.send(
    'fs-op',
    guest.roomId,
    encodeFilePayload('fs-op', { requestId: randomId(), operation }),
    guest.hostUserId,
  );
}

async function summaryText(): Promise<string> {
  await vscode.commands.executeCommand(COMMAND_IDS.sessionSummary);
  const document = vscode.window.activeTextEditor?.document;
  assert.equal(document?.languageId, 'markdown');
  return document.getText();
}

describe('session summary', () => {
  it('says what happened in the session, during it and after it ends', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-summary-'));
    writeFileSync(join(root, 'app.ts'), APP);
    writeFileSync(join(root, 'old.ts'), 'one\ntwo\n');
    writeFileSync(join(root, 'same.ts'), 'same\n');
    writeFileSync(join(root, '.env'), `TOKEN=${SECRET}\n`);
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const uri = vscode.Uri.file(join(root, 'app.ts'));
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document);
    await waitFor(() => session.texts.at(uri) !== null, 'the file to share');

    const ama = await joinAs(session, 'Ama');
    const appId = fileIdOf(ama, 'app.ts');
    const text = await openSharedDoc(ama.peer, ama.roomId, ama.hostUserId, appId);
    text.doc?.transact(() => {
      text.insert(text.length, 'export const extra = true;\n');
    }, LOCAL_ORIGIN);
    ama.peer.registry.flush();
    await waitFor(() => document.getText().includes('extra'), 'Ama’s edit');

    changeFiles(ama, { op: 'create', path: 'notes.md', kind: 'file' });
    await waitFor(() => fileIdOf(ama, 'notes.md') !== '', 'the new file');
    changeFiles(ama, { op: 'delete', path: 'old.ts' });
    await waitFor(() => fileIdOf(ama, 'old.ts') === '', 'the file to go');

    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor', suggest: true }));
    const kofi = await joinAs(session, 'Kofi');
    const kofiText = await openSharedDoc(kofi.peer, kofi.roomId, kofi.hostUserId, appId);
    const at = APP.indexOf('41');
    kofi.peer.client.send(
      'suggest-op',
      kofi.roomId,
      encodeFilePayload('suggest-op', {
        requestId: randomId(),
        operation: {
          kind: 'set',
          fileId: appId,
          suggestions: [
            {
              id: 'answer',
              start: toRelativePosition(kofiText, at),
              end: toRelativePosition(kofiText, at + 2, -1),
              insert: '42',
              original: '41',
            },
          ],
        },
      }),
      kofi.hostUserId,
    );
    await waitFor(() => session.suggestions.suggestions().has('answer'), 'the suggestion');
    await vscode.commands.executeCommand(COMMAND_IDS.acceptSuggestion, 'answer');
    await waitFor(() => document.getText().includes('= 42;'), 'the accepted suggestion');

    await api.comments.addComment(uri, new vscode.Range(1, 0, 1, 5), 'Should this be shorter?');
    session.ai.invite('test-model', 'Tester (AI)');
    assert.equal(
      (await session.ai.ask({ text: `Explain the token ${SECRET}`, fileId: appId, lines: null }))
        .ok,
      true,
    );

    const during = await summaryText();
    assert.match(during, /^# CoEdit session: /);
    assert.match(during, /Ama.*Kofi.* worked together for 1 minute/);
    assert.match(during, /- `app\.ts`, \+2 −1 lines, by Ama and Kofi\n/);
    assert.match(during, /- `notes\.md` \(new\), by Ama\n/);
    assert.match(during, /- `old\.ts` \(deleted\).*, by Ama\n/);
    assert.match(during, /- `app\.ts`, line 2: \*\*.+\*\*: Should this be shorter\?\n/);
    assert.match(during, /- `app\.ts`: `41` → `42`, by Kofi, accepted by VS Code User\n/);
    assert.match(during, /- \*\*VS Code User\*\* about `app\.ts`: Explain the token /);
    assert.equal(during.includes(SECRET), false);
    assert.equal(during.includes('.env'), false);
    assert.equal(during.includes('same.ts'), false);

    await vscode.commands.executeCommand(COMMAND_IDS.endSession);
    await waitFor(() => api.sessions.current === null, 'the session to end');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    assert.equal(await summaryText(), during);
    ama.peer.client.close();
    kofi.peer.client.close();
    rmSync(root, { recursive: true, force: true });
  });
});
