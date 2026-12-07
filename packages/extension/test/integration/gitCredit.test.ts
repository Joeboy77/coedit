import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_ORIGIN, readManifest, readRoomMeta, writeCredit } from '@coedit/core';
import { initCrypto } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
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
  await vscode.workspace
    .getConfiguration('coedit')
    .update('autoCoAuthors', true, vscode.ConfigurationTarget.Global);
});

after(async () => {
  await vscode.workspace
    .getConfiguration('coedit')
    .update('autoCoAuthors', undefined, vscode.ConfigurationTarget.Global);
  await relay.server.close();
});

afterEach(async () => {
  const api = await coeditApi();
  api.sessions.end();
  api.setApprovals(null);
});

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Host',
  GIT_AUTHOR_EMAIL: 'host@example.com',
  GIT_COMMITTER_NAME: 'Host',
  GIT_COMMITTER_EMAIL: 'host@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, env: GIT_ENV, encoding: 'utf8' });
}

function repositoryWithFiles(): string {
  const root = mkdtempSync(join(tmpdir(), 'coedit-git-'));
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'b.ts'), 'export const b = 2;\n');
  writeFileSync(join(root, 'c.ts'), 'export const c = 3;\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'Initial commit');
  return root;
}

async function eventually(check: () => Promise<boolean>, description: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${description}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

interface Guest {
  readonly peer: Peer;
  readonly roomDoc: Y.Doc;
}

async function joinAs(
  invite: NonNullable<ReturnType<typeof parseInviteLink>>,
  name: string,
  email: string,
): Promise<Guest> {
  const identity = await signInPeer(relay, name);
  const peer = await connectPeer(relay, identity, invite.roomId, invite.key, {
    kind: 'invite',
    inviteToken: invite.inviteToken,
  });
  const roomDoc = new Y.Doc();
  peer.registry.register(invite.roomId, roomDoc);
  await peer.registry.whenSynced(invite.roomId);
  roomDoc.transact(() => {
    writeCredit(roomDoc, identity.userId, { name, email });
  }, LOCAL_ORIGIN);
  peer.registry.flush();
  return { peer, roomDoc };
}

async function append(guest: Guest, roomId: string, path: string, line: string): Promise<void> {
  const fileId = [...readManifest(guest.roomDoc)].find(([, entry]) => entry.path === path)?.[0];
  const hostUserId = readRoomMeta(guest.roomDoc)?.hostUserId;
  assert.ok(fileId !== undefined && hostUserId !== undefined);
  const text = await openSharedDoc(guest.peer, roomId, hostUserId, fileId);
  const doc = text.doc;
  assert.ok(doc);
  doc.transact(() => {
    text.insert(text.length, line);
  }, LOCAL_ORIGIN);
  guest.peer.registry.flush();
}

describe('Git co-author credit', () => {
  it('credits exactly the guests who changed the staged files', async () => {
    const api = await coeditApi();
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const root = repositoryWithFiles();
    const host = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const invite = parseInviteLink(linkOf(host));
    assert.ok(invite);
    const kofi = await joinAs(invite, 'Kofi', 'kofi@example.com');
    const ama = await joinAs(invite, 'Ama', 'ama@example.com');

    await append(kofi, invite.roomId, 'a.ts', '// Kofi\n');
    await append(ama, invite.roomId, 'b.ts', '// Ama\n');
    await waitFor(
      () =>
        readFileSync(join(root, 'a.ts'), 'utf8').includes('// Kofi') &&
        readFileSync(join(root, 'b.ts'), 'utf8').includes('// Ama'),
      'both guest edits to reach the disk',
    );
    const fileA = vscode.Uri.file(join(root, 'a.ts'));
    const fileB = vscode.Uri.file(join(root, 'b.ts'));
    await eventually(
      async () => (await api.credit.contributorsOf([fileA, fileB])).length === 2,
      'the ledger to record both guests',
    );

    const gitApi = api.credit.gitApi;
    assert.ok(gitApi);
    const repository = await gitApi.openRepository(vscode.Uri.file(root));
    assert.ok(repository);
    repository.inputBox.value = 'Update a';
    git(root, 'add', 'a.ts');
    await repository.status();
    const expected = 'Update a\n\nCo-authored-by: Kofi <kofi@example.com>';
    await waitFor(() => repository.inputBox.value === expected, 'the Kofi trailer');

    git(root, 'commit', '-q', '-m', repository.inputBox.value);
    await repository.status();
    await eventually(
      async () => (await api.credit.contributorsOf([fileA])).length === 0,
      'the ledger to forget the committed file',
    );
    assert.deepEqual(
      (await api.credit.contributorsOf([fileB])).map((person) => person.name),
      ['Ama'],
    );
    assert.equal(git(root, 'log', '-1', '--format=%B').trim(), expected);

    kofi.peer.client.close();
    ama.peer.client.close();
  });
});
