import * as assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  decodeFilePayload,
  encodeFilePayload,
  fromBase64,
  LOCAL_ORIGIN,
  readManifest,
  readRoomMeta,
  toBase64,
  type FilePayload,
  type FsOperation,
  type ManifestEntry,
} from '@coedit/core';
import { encodeRoomKey, initCrypto, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { pickedShareRequest } from '../../src/host/shareRequests.js';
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

const MARKER = 'COEDIT-SECRET-MARKER-7f3a9c';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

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

function write(root: string, path: string, content: string | Uint8Array): void {
  const target = join(root, ...path.split('/'));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function projectWithSecrets(): string {
  const root = mkdtempSync(join(tmpdir(), 'coedit-folder-'));
  write(root, '.gitignore', 'node_modules/\n*.log\n');
  write(root, '.coeditignore', 'private/\n');
  write(root, '.env', `API_KEY=${MARKER}\n`);
  write(root, 'config/secrets.json', `{"token":"${MARKER}"}\n`);
  write(root, 'config/app.json', '{"name":"demo"}\n');
  write(root, 'node_modules/pkg/index.js', `module.exports = "${MARKER}";\n`);
  write(root, 'debug.log', `${MARKER}\n`);
  write(root, 'private/notes.md', `${MARKER}\n`);
  write(root, 'src/app.ts', 'export const app = 1;\n');
  write(root, 'src/util.ts', 'export const util = 2;\n');
  write(root, 'logo.png', PNG);
  return root;
}

interface GuestView {
  readonly peer: Peer;
  readonly roomId: string;
  readonly hostUserId: string;
  readonly roomDoc: Y.Doc;
  readonly seen: string[];
  manifest(): Map<string, ManifestEntry & { fileId: string }>;
  fsOp(operation: FsOperation): Promise<FilePayload<'fs-result'>>;
  blob(fileId: string): Promise<FilePayload<'blob-data'>>;
}

async function joinAsGuest(inviteLink: string, name: string): Promise<GuestView> {
  const invite = parseInviteLink(inviteLink);
  assert.ok(invite);
  const identity = await signInPeer(relay, name);
  const peer = await connectPeer(relay, identity, invite.roomId, invite.key, {
    kind: 'invite',
    inviteToken: invite.inviteToken,
  });
  const decoder = new TextDecoder();
  const seen: string[] = [];
  const replies = new Map<string, FilePayload<'fs-result'> | FilePayload<'blob-data'>>();
  peer.client.onMessage.on((message) => {
    seen.push(decoder.decode(message.payload));
    if (message.type === 'fs-result' || message.type === 'blob-data') {
      const payload = decodeFilePayload(message.type, message.payload);
      if (payload !== null) {
        replies.set(payload.requestId, payload);
      }
    }
  });
  const roomDoc = new Y.Doc();
  peer.registry.register(invite.roomId, roomDoc);
  await peer.registry.whenSynced(invite.roomId);
  const hostUserId = readRoomMeta(roomDoc)?.hostUserId ?? '';
  const ask = async (type: 'fs-op' | 'blob-read', body: object): Promise<unknown> => {
    const requestId = randomId();
    const payload = { requestId, ...body } as FilePayload<'fs-op'> & FilePayload<'blob-read'>;
    peer.client.send(type, invite.roomId, encodeFilePayload(type, payload), hostUserId);
    await waitFor(() => replies.has(requestId), `an answer to ${type}`);
    return replies.get(requestId);
  };
  return {
    peer,
    roomId: invite.roomId,
    hostUserId,
    roomDoc,
    seen,
    manifest: () =>
      new Map(
        [...readManifest(roomDoc)].map(([fileId, entry]) => [entry.path, { ...entry, fileId }]),
      ),
    fsOp: async (operation) => (await ask('fs-op', { operation })) as FilePayload<'fs-result'>,
    blob: async (fileId) => (await ask('blob-read', { fileId })) as FilePayload<'blob-data'>,
  };
}

function fileIdOf(guest: GuestView, path: string): string {
  const entry = guest.manifest().get(path);
  assert.ok(entry, `${path} is in the manifest`);
  return entry.fileId;
}

describe('sharing a folder', () => {
  it('shares the project, withholds secrets and syncs edits and file operations', async () => {
    const api = await coeditApi();
    const approvals = answerJoinsWith({ accept: true, role: 'editor' });
    api.setApprovals(approvals);
    const logLines: string[] = [];
    const stopLog = api.log.onLine.on((line) => logLines.push(line.message));
    const root = projectWithSecrets();
    const session = await api.sessions.host(
      { scope: { root: vscode.Uri.file(root) } },
      relay.serverUrl,
    );
    const keyText = encodeRoomKey(parseInviteLink(linkOf(session))?.key ?? new Uint8Array());
    const guest = await joinAsGuest(linkOf(session), 'Folder Guest');

    const manifest = guest.manifest();
    for (const path of [
      '.gitignore',
      '.coeditignore',
      'config',
      'config/app.json',
      'src',
      'src/app.ts',
      'src/util.ts',
      'logo.png',
    ]) {
      assert.equal(manifest.get(path)?.protected, false, path);
    }
    assert.equal(manifest.get('logo.png')?.kind, 'binary');
    assert.equal(manifest.get('logo.png')?.readOnly, true);
    for (const path of ['.env', 'config/secrets.json', 'private']) {
      assert.equal(manifest.get(path)?.protected, true, path);
      assert.equal(manifest.get(path)?.size, 0, path);
    }
    for (const path of [
      'node_modules',
      'node_modules/pkg/index.js',
      'debug.log',
      'private/notes.md',
    ]) {
      assert.equal(manifest.has(path), false, path);
    }
    assert.deepEqual([...session.files.withheld].sort(), [
      '.env',
      'config/secrets.json',
      'private',
    ]);

    const envDoc = new Y.Doc();
    const envId = fileIdOf(guest, '.env');
    guest.peer.client.send(
      'doc-open',
      guest.roomId,
      encodeFilePayload('doc-open', { fileId: envId }),
      guest.hostUserId,
    );
    guest.peer.registry.register(envId, envDoc);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(guest.peer.registry.isSynced(envId), false);
    assert.equal(envDoc.getText('content').length, 0);

    const envBlob = await guest.blob(envId);
    assert.equal(envBlob.ok ? 'ok' : envBlob.error, 'protected');
    const logo = await guest.blob(fileIdOf(guest, 'logo.png'));
    assert.ok(logo.ok);
    assert.deepEqual(fromBase64(logo.data), PNG);

    const appText = await openSharedDoc(
      guest.peer,
      guest.roomId,
      guest.hostUserId,
      fileIdOf(guest, 'src/app.ts'),
    );
    assert.equal(appText.toJSON(), 'export const app = 1;\n');
    appText.doc?.transact(() => {
      appText.insert(0, '// from the guest\n');
    }, LOCAL_ORIGIN);
    await waitFor(
      () => readFileSync(join(root, 'src', 'app.ts'), 'utf8').startsWith('// from the guest\n'),
      'the guest edit to be saved on the host',
    );

    const utilText = await openSharedDoc(
      guest.peer,
      guest.roomId,
      guest.hostUserId,
      fileIdOf(guest, 'src/util.ts'),
    );
    write(root, 'src/util.ts', 'export const util = 3;\n');
    await waitFor(
      () => utilText.toJSON() === 'export const util = 3;\n',
      'the external change on the host to reach the guest',
    );

    assert.equal(
      (
        await guest.fsOp({
          op: 'create',
          path: 'src/new.ts',
          kind: 'file',
          content: toBase64(new TextEncoder().encode('hi')),
        })
      ).ok,
      true,
    );
    assert.equal(readFileSync(join(root, 'src', 'new.ts'), 'utf8'), 'hi');
    assert.equal(guest.manifest().has('src/new.ts'), true);
    assert.equal((await guest.fsOp({ op: 'create', path: 'docs', kind: 'dir' })).ok, true);
    assert.equal(guest.manifest().get('docs')?.kind, 'dir');
    assert.equal(
      (await guest.fsOp({ op: 'rename', from: 'src/new.ts', to: 'docs/new.ts' })).ok,
      true,
    );
    assert.equal(existsSync(join(root, 'docs', 'new.ts')), true);
    assert.equal(guest.manifest().has('src/new.ts'), false);
    assert.equal(guest.manifest().has('docs/new.ts'), true);
    assert.equal((await guest.fsOp({ op: 'delete', path: 'docs' })).ok, true);
    assert.equal(existsSync(join(root, 'docs')), false);
    assert.equal(guest.manifest().has('docs/new.ts'), false);

    const refusals: [FsOperation, string][] = [
      [{ op: 'create', path: '.env.local', kind: 'file' }, 'protected'],
      [{ op: 'create', path: 'private/more.md', kind: 'file' }, 'protected'],
      [{ op: 'create', path: '../escape.ts', kind: 'file' }, 'invalid_path'],
      [{ op: 'create', path: '/etc/passwd', kind: 'file' }, 'invalid_path'],
      [{ op: 'create', path: 'node_modules/x.js', kind: 'file' }, 'forbidden'],
      [{ op: 'create', path: 'src/app.ts', kind: 'file' }, 'exists'],
      [{ op: 'rename', from: '.env', to: 'env.txt' }, 'protected'],
      [{ op: 'rename', from: 'src/app.ts', to: 'secrets.txt' }, 'protected'],
      [{ op: 'delete', path: 'config' }, 'protected'],
      [{ op: 'delete', path: 'config/secrets.json' }, 'protected'],
      [{ op: 'delete', path: 'missing.ts' }, 'not_found'],
      [{ op: 'delete', path: '.gitignore' }, 'forbidden'],
    ];
    for (const [operation, error] of refusals) {
      const result = await guest.fsOp(operation);
      assert.deepEqual(result.ok ? 'ok' : result.error, error, JSON.stringify(operation));
    }
    assert.equal(existsSync(join(root, '.gitignore')), true);
    assert.equal(readFileSync(join(root, '.env'), 'utf8'), `API_KEY=${MARKER}\n`);

    write(root, 'src/fresh.ts', 'fresh\n');
    write(root, '.env.production', `${MARKER}\n`);
    await waitFor(
      () => guest.manifest().has('src/fresh.ts') && guest.manifest().has('.env.production'),
      'files created on the host to appear',
    );
    assert.equal(guest.manifest().get('.env.production')?.protected, true);

    const everything = guest.seen.join('\n');
    assert.equal(everything.includes(MARKER), false, 'the marker reached the guest');
    stopLog();
    assert.equal(logLines.join('\n').includes(MARKER), false, 'the marker reached the log');
    assert.equal(logLines.join('\n').includes(keyText), false, 'the room key reached the log');
    assert.equal(relay.logLines.join('\n').includes(MARKER), false);
    guest.peer.client.close();
  });

  it('asks the host before a guest edit to a rule file changes protection', async () => {
    const api = await coeditApi();
    const approvals = answerJoinsWith({ accept: true, role: 'editor' });
    api.setApprovals(approvals);
    const root = projectWithSecrets();
    const session = await api.sessions.host(
      { scope: { root: vscode.Uri.file(root) } },
      relay.serverUrl,
    );
    const guest = await joinAsGuest(linkOf(session), 'Rule Editor');
    const ignoreText = await openSharedDoc(
      guest.peer,
      guest.roomId,
      guest.hostUserId,
      fileIdOf(guest, '.coeditignore'),
    );
    ignoreText.doc?.transact(() => {
      ignoreText.delete(0, ignoreText.length);
      ignoreText.insert(0, '!.env\n');
    }, LOCAL_ORIGIN);
    await waitFor(() => approvals.ruleChanges.length > 0, 'the host to be asked');
    assert.deepEqual(approvals.ruleChanges, ['.coeditignore']);
    const ignorePath = join(root, '.coeditignore');
    await waitFor(
      () => readFileSync(ignorePath, 'utf8') === '!.env\n',
      'the declined rules to reach the disk',
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(guest.manifest().get('.env')?.protected, true);

    write(root, '.coeditignore', '!.env\n');
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(guest.manifest().get('.env')?.protected, true, 'a repeated save lifted the hold');
    assert.deepEqual(approvals.ruleChanges, ['.coeditignore']);

    write(root, '.coeditignore', 'private/\n!.env\n');
    await waitFor(
      () => guest.manifest().get('.env')?.protected === false,
      'a rule change made on the host disk to apply',
    );
    assert.equal(guest.seen.join('\n').includes(MARKER), false);
    guest.peer.client.close();
  });

  it('never follows a symbolic link out of the shared folder', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const outside = mkdtempSync(join(tmpdir(), 'coedit-outside-'));
    write(outside, 'id_key', `${MARKER}\n`);
    const root = projectWithSecrets();
    try {
      symlinkSync(join(outside, 'id_key'), join(root, 'early-link.txt'));
    } catch {
      this.skip();
    }
    const session = await api.sessions.host(
      { scope: { root: vscode.Uri.file(root) } },
      relay.serverUrl,
    );
    const guest = await joinAsGuest(linkOf(session), 'Link Follower');
    assert.equal(guest.manifest().has('early-link.txt'), false);
    symlinkSync(join(outside, 'id_key'), join(root, 'src', 'late-link.ts'));
    write(root, 'src/after-link.ts', 'after\n');
    await waitFor(
      () => guest.manifest().has('src/after-link.ts'),
      'a later file to appear',
      30_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(guest.manifest().has('src/late-link.ts'), false);
    assert.equal(guest.seen.join('\n').includes(MARKER), false);
    guest.peer.client.close();
  });

  it('ignores file operations from a viewer', async () => {
    const api = await coeditApi();
    api.setApprovals(answerJoinsWith({ accept: true, role: 'viewer' }));
    const root = projectWithSecrets();
    const session = await api.sessions.host(
      { scope: { root: vscode.Uri.file(root) } },
      relay.serverUrl,
    );
    const guest = await joinAsGuest(linkOf(session), 'Viewer');
    guest.peer.client.send(
      'fs-op',
      guest.roomId,
      encodeFilePayload('fs-op', {
        requestId: randomId(),
        operation: { op: 'create', path: 'viewer.ts', kind: 'file' },
      }),
      guest.hostUserId,
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(existsSync(join(root, 'viewer.ts')), false);
    assert.equal(guest.manifest().has('viewer.ts'), false);
    guest.peer.client.close();
  });

  it('refuses to share a single protected file', async () => {
    const api = await coeditApi();
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const root = projectWithSecrets();
    const session = await api.sessions.host(
      { scope: { root: vscode.Uri.file(root), onlyPaths: new Set(['.env']) } },
      relay.serverUrl,
    );
    const guest = await joinAsGuest(linkOf(session), 'Single File');
    assert.deepEqual([...guest.manifest().keys()], ['.env']);
    assert.equal(guest.manifest().get('.env')?.protected, true);
    assert.equal(guest.seen.join('\n').includes(MARKER), false);
    guest.peer.client.close();
  });
});

describe('changing the shared scope', () => {
  it('shares a hand-picked set and adds and removes items during the session', async () => {
    const api = await coeditApi();
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const root = projectWithSecrets();
    const uri = (path: string) => vscode.Uri.file(join(root, ...path.split('/')));
    const request = pickedShareRequest([uri('src/app.ts'), uri('config')]);
    assert.ok(request);
    assert.equal(request.scope.root.fsPath, vscode.Uri.file(root).fsPath);
    const session = await api.sessions.host(request, relay.serverUrl);
    const guest = await joinAsGuest(linkOf(session), 'Picked Guest');
    const paths = () => [...guest.manifest().keys()].sort();
    assert.deepEqual(paths(), [
      'config',
      'config/app.json',
      'config/secrets.json',
      'src',
      'src/app.ts',
    ]);
    assert.equal(guest.manifest().get('config/secrets.json')?.protected, true);

    await vscode.commands.executeCommand('coedit.addToScope', uri('src/util.ts'), [
      uri('src/util.ts'),
      uri('logo.png'),
    ]);
    await waitFor(
      () => guest.manifest().has('src/util.ts') && guest.manifest().has('logo.png'),
      'the guest to see the added files',
    );
    await vscode.commands.executeCommand('coedit.removeFromScope', uri('config'), [uri('config')]);
    await waitFor(
      () => paths().every((path) => !path.startsWith('config')),
      'the guest to lose the removed folder',
    );
    assert.deepEqual([...(session.scope.onlyPaths ?? [])].sort(), [
      'logo.png',
      'src/app.ts',
      'src/util.ts',
    ]);
    assert.equal(readRoomMeta(guest.roomDoc)?.scopeKind, 'files');
    guest.peer.client.close();
  });

  it('leaves a removed folder out of a whole-folder share until it is added back', async () => {
    const api = await coeditApi();
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const root = projectWithSecrets();
    const src = vscode.Uri.file(join(root, 'src'));
    const session = await api.sessions.host(
      { scope: { root: vscode.Uri.file(root) } },
      relay.serverUrl,
    );
    const guest = await joinAsGuest(linkOf(session), 'Scope Guest');
    assert.ok(guest.manifest().has('src/app.ts'));

    await vscode.commands.executeCommand('coedit.removeFromScope', src, [src]);
    await waitFor(() => !guest.manifest().has('src'), 'the guest to lose src');
    const refused = await guest.fsOp({ op: 'create', path: 'src', kind: 'dir' });
    assert.deepEqual(refused, { requestId: refused.requestId, ok: false, error: 'forbidden' });
    write(root, 'src/later.ts', 'export const later = 3;\n');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(guest.manifest().has('src/later.ts'), false);

    await vscode.commands.executeCommand('coedit.addToScope', src, [src]);
    await waitFor(
      () => guest.manifest().has('src/app.ts') && guest.manifest().has('src/later.ts'),
      'the guest to see src again',
    );
    assert.equal(session.scope.excluded, undefined);
    guest.peer.client.close();
  });
});
