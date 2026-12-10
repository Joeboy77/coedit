import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initCrypto } from '@coedit/protocol';
import * as vscode from 'vscode';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import type { ApprovalPrompt } from '../../src/session/session.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  linkOf,
  type LocalRelay,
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
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'coedit-sidebar-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'app.ts'), 'export const app = 1;\n');
  writeFileSync(join(root, 'README.md'), '# Demo\n');
  writeFileSync(join(root, '.env'), 'TOKEN=abcdef123456\n');
  return root;
}

describe('sidebar', () => {
  it('shows the host the invite link, the shared files and the session', async () => {
    const api = await coeditApi();
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(project())),
      relay.serverUrl,
    );

    const participants = api.sidebar.participants.getChildren();
    assert.deepEqual(participants[0], { kind: 'invite' });
    const inviteItem = api.sidebar.participants.getTreeItem(participants[0]);
    assert.equal(inviteItem.label, 'Copy invite link');
    await vscode.commands.executeCommand(inviteItem.command?.command ?? '');
    assert.equal(await vscode.env.clipboard.readText(), linkOf(session));

    await waitFor(() => api.sidebar.sharedFiles.topLevel.length > 0, 'the shared files');
    assert.deepEqual(
      api.sidebar.sharedFiles.topLevel.map((node) => [node.name, node.protected]),
      [
        ['src', false],
        ['.env', true],
        ['README.md', false],
      ],
    );
    const ids = api.sidebar.session.current.map((row) => row.id);
    assert.deepEqual(ids, [
      'status',
      'invite',
      'keepAlive',
      'restriction',
      'suggestMode',
      'suggestions',
      'recording',
      'ports',
      'history',
      'end',
    ]);
    assert.match(String(api.sidebar.session.current[1]?.description), /expires in 7 days/);
  });

  it('lets a guest in when the host takes longer than ten seconds to answer', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const slow: ApprovalPrompt = {
      ...answerJoinsWith(null),
      ask: () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({ accept: true, role: 'viewer' });
          }, 12_000);
        }),
    };
    api.setApprovals(slow);
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(project())),
      relay.serverUrl,
    );
    const invite = parseInviteLink(linkOf(session));
    assert.ok(invite);
    const identity = await signInPeer(relay, 'Patient Guest');
    const guest = await connectPeer(relay, identity, invite.roomId, invite.key, {
      kind: 'invite',
      inviteToken: invite.inviteToken,
    });
    assert.equal(guest.client.role, 'viewer');
    await waitFor(
      () => session.roleOf(identity.userId) === 'viewer',
      'the host to admit the guest',
    );
    guest.client.close();
  });
});
