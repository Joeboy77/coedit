import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRoomMeta, writeManifestEntry, writeRoomMeta, type HttpRequest } from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { ChangesSharer, requestChanges } from '../../src/review/changesShare.js';
import type { HostSession } from '../../src/session/hostSession.js';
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
  type Peer,
  signInPeer,
  startLocalRelay,
  waitFor,
} from './support.js';

const SECRET = 'COEDIT-REVIEW-SECRET-9b2c';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Host',
  GIT_AUTHOR_EMAIL: 'host@example.com',
  GIT_COMMITTER_NAME: 'Host',
  GIT_COMMITTER_EMAIL: 'host@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
};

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

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, env: GIT_ENV, encoding: 'utf8' });
}

function changedRepository(): string {
  const root = mkdtempSync(join(tmpdir(), 'coedit-review-'));
  writeFileSync(join(root, 'app.ts'), `export const token = '${SECRET}';\nexport const app = 1;\n`);
  writeFileSync(join(root, 'old.ts'), 'export const old = true;\n');
  writeFileSync(join(root, '.env'), `TOKEN=${SECRET}\n`);
  git(root, 'init', '-q', '-b', 'feature/login');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'Initial commit');
  git(root, 'remote', 'add', 'origin', 'https://github.com/Joeboy77/coedit.git');
  writeFileSync(join(root, 'app.ts'), `export const token = '${SECRET}';\nexport const app = 2;\n`);
  writeFileSync(join(root, '.env'), `TOKEN=${SECRET}\nOTHER=1\n`);
  writeFileSync(join(root, 'new.ts'), 'export const fresh = 1;\n');
  rmSync(join(root, 'old.ts'));
  return root;
}

async function share(root: string, showChanges: boolean): Promise<HostSession> {
  const api = await coeditApi();
  api.setApprovals(
    answerJoinsWith({ accept: true, role: 'viewer' }, false, true, null, false, showChanges),
  );
  return api.sessions.host(folderShareRequest(vscode.Uri.file(root)), relay.serverUrl);
}

async function joinAs(
  session: HostSession,
  name: string,
): Promise<{ peer: Peer; hostUserId: string; roomId: string }> {
  const invite = parseInviteLink(linkOf(session));
  assert.ok(invite);
  const identity = await signInPeer(relay, name);
  const peer = await connectPeer(relay, identity, invite.roomId, invite.key, {
    kind: 'invite',
    inviteToken: invite.inviteToken,
  });
  const roomDoc = new Y.Doc();
  peer.registry.register(invite.roomId, roomDoc);
  await peer.registry.whenSynced(invite.roomId);
  return { peer, hostUserId: readRoomMeta(roomDoc)?.hostUserId ?? '', roomId: invite.roomId };
}

describe('review workflow', () => {
  it('shows a guest the host’s uncommitted changes without protected files or secrets', async function () {
    this.timeout(60_000);
    const root = changedRepository();
    const session = await share(root, true);
    const { peer, hostUserId, roomId } = await joinAs(session, 'Ama');

    const changes = await requestChanges(roomId, hostUserId, peer.client).result;
    assert.equal(changes.branch, 'feature/login');
    assert.deepEqual(
      changes.files.map((file) => [file.path, file.status]),
      [
        ['app.ts', 'modified'],
        ['new.ts', 'added'],
        ['old.ts', 'deleted'],
      ],
    );
    const app = changes.files.find((file) => file.path === 'app.ts');
    assert.ok(app?.original?.includes('export const app = 1;'));
    const everything = JSON.stringify(changes);
    assert.equal(everything.includes('.env'), false);
    assert.equal(everything.includes(SECRET), false);
    peer.client.close();
  });

  it('tells the guest when the host declines', async function () {
    this.timeout(60_000);
    const session = await share(changedRepository(), false);
    const { peer, hostUserId, roomId } = await joinAs(session, 'Kofi');
    await assert.rejects(
      requestChanges(roomId, hostUserId, peer.client).result,
      /chose not to show/,
    );
    peer.client.close();
  });

  it('exports open comments to Markdown and posts them as a pull request review', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const root = changedRepository();
    await share(root, false);
    const uri = vscode.Uri.file(join(root, 'app.ts'));
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
    await waitFor(
      () => (api.sessions.current?.texts.at(uri) ?? null) !== null,
      'the file to share',
    );
    await api.comments.addComment(uri, new vscode.Range(1, 0, 1, 5), 'Why two?');
    await api.comments.addComment(uri, new vscode.Range(0, 0, 0, 5), 'Move the token out');

    await vscode.commands.executeCommand(COMMAND_IDS.exportComments);
    const markdown = vscode.window.activeTextEditor?.document;
    assert.equal(markdown?.languageId, 'markdown');
    assert.ok(markdown.getText().includes('## `app.ts`, line 1'));
    assert.ok(markdown.getText().includes('> Why two?'));

    const calls: { url: string; request: HttpRequest }[] = [];
    const answers: unknown[] = [
      [{ number: 12, title: 'Login', html_url: 'https://github.com/Joeboy77/coedit/pull/12' }],
      [
        {
          filename: 'app.ts',
          patch:
            '@@ -1,2 +1,2 @@\n export const token = 1;\n-export const app = 1;\n+export const app = 2;',
        },
      ],
      { html_url: 'https://github.com/Joeboy77/coedit/pull/12#pullrequestreview-1' },
    ];
    const asked: string[] = [];
    api.setPullReviews({
      fetch: (target, request) => {
        calls.push({ url: target, request });
        const body = answers.shift();
        return Promise.resolve({ status: 200, json: () => Promise.resolve(body) });
      },
      token: () => Promise.resolve('test-token'),
      confirm: (message) => {
        asked.push(message);
        return Promise.resolve(true);
      },
    });
    await vscode.commands.executeCommand(COMMAND_IDS.postReview);
    api.setPullReviews(null);
    assert.equal(calls.length, 3);
    assert.match(asked[0] ?? '', /2 comment threads to pull request #12/);
    assert.match(calls[0]?.url ?? '', /head=Joeboy77%3Afeature%2Flogin/);
    const review = JSON.parse(calls[2]?.request.body ?? '{}') as {
      comments: { path: string; line: number; body: string }[];
    };
    assert.deepEqual(
      review.comments.map((comment) => [comment.path, comment.line]),
      [
        ['app.ts', 1],
        ['app.ts', 2],
      ],
    );
  });

  it('opens the host’s changes for a VS Code guest beside the live files', async function () {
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
    });
    writeManifestEntry(roomDoc, fileId, {
      path: 'notes.md',
      kind: 'text',
      size: 10,
      readOnly: false,
      protected: false,
    });
    const fileDoc = new Y.Doc();
    fileDoc.getText('content').insert(0, 'new notes\n');
    host.registry.register(room.roomId, roomDoc);
    host.registry.register(fileId, fileDoc);
    const sharer = new ChangesSharer(room.roomId, host.client, {
      confirm: () => Promise.resolve(true),
      collect: () =>
        Promise.resolve({
          branch: 'main',
          files: [
            { path: 'gone.md', status: 'deleted', original: 'bye\n', skipped: null },
            { path: 'logo.png', status: 'modified', original: null, skipped: 'binary' },
            { path: 'notes.md', status: 'modified', original: 'old notes\n', skipped: null },
          ],
        }),
    });

    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    await guestDocument(session);
    await vscode.commands.executeCommand(COMMAND_IDS.reviewHostChanges);
    const opened = api.reviews.lastOpened;
    assert.ok(opened);
    assert.equal(opened.title, 'Changes by Headless Host on main');
    assert.equal(opened.skipped, 'Not shown: 1 binary file (logo.png).');
    const texts = await Promise.all(
      opened.resources.map(async ([, before, after]) => [
        (await vscode.workspace.openTextDocument(before)).getText(),
        after.scheme,
        (await vscode.workspace.openTextDocument(after)).getText(),
      ]),
    );
    assert.deepEqual(texts, [
      ['bye\n', 'coedit-base', ''],
      ['old notes\n', session.uriOfPath('notes.md').scheme, 'new notes\n'],
    ]);

    sharer.dispose();
    host.client.close();
    await waitFor(() => api.sessions.current === null, 'the session to end');
  });
});
