import * as assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  lockPositions,
  encodeFilePayload,
  GuestAiRoom,
  readCommentThreads,
  readManifest,
  readRoomMeta,
} from '@coedit/core';
import { initCrypto } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import type { AiModel } from '../../src/ai/hostAi.js';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { toRelativePosition } from '../../src/presence/positions.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import { COMMAND_IDS } from '../../src/ui/commandIds.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  linkOf,
  type LocalRelay,
  openSharedDoc,
  signInPeer,
  startLocalRelay,
  waitFor,
} from './support.js';

const SECRET = 'sk_live_ai_secret_31415';

const APP = [
  'function add(a, b) {',
  '  const total = a + b;',
  '  return total;',
  '}',
  'module.exports = { add };',
  '',
].join('\n');

const CONFIG = `module.exports = { key: '${SECRET}' };\n`;

const CHANGE = [
  'Added a check so add() refuses things that are not numbers.',
  '',
  'FILE: app.js',
  '<<<<<<< SEARCH',
  '  return total;',
  '=======',
  '  if (Number.isNaN(total)) {',
  "    throw new Error('not a number');",
  '  }',
  '  return total;',
  '>>>>>>> REPLACE',
].join('\n');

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

function fakeModel(prompts: string[], replies: string[]): AiModel {
  return {
    provider: 'vscode',
    id: 'fake-model',
    name: 'Fake Model',
    vendor: 'tests',
    send: async function* (prompt) {
      prompts.push(prompt);
      await Promise.resolve();
      yield replies.shift() ?? 'Nothing to change.';
    },
  };
}

describe('AI participant', () => {
  it('answers a guest with a suggestion the host accepts, and never sends protected files or secrets', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-ai-'));
    writeFileSync(join(root, 'app.js'), APP);
    writeFileSync(join(root, 'config.js'), CONFIG);
    writeFileSync(
      join(root, '.env'),
      `API_TOKEN=${SECRET}\nOTHER_VALUE=protected_only_value_2718\n`,
    );
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const invite = parseInviteLink(linkOf(session));
    assert.ok(invite);
    const join_ = async (name: string) => {
      const identity = await signInPeer(relay, name);
      const peer = await connectPeer(relay, identity, invite.roomId, invite.key, {
        kind: 'invite',
        inviteToken: invite.inviteToken,
      });
      const roomDoc = new Y.Doc();
      peer.registry.register(invite.roomId, roomDoc);
      await peer.registry.whenSynced(invite.roomId);
      const ai = new GuestAiRoom({
        roomId: invite.roomId,
        roomDoc,
        client: peer.client,
        userId: identity.userId,
        hostUserId: readRoomMeta(roomDoc)?.hostUserId ?? '',
      });
      return { identity, peer, roomDoc, ai };
    };
    const ama = await join_('Ama');
    const yaw = await join_('Yaw');
    session.setRole(yaw.identity.userId, 'viewer');
    await waitFor(() => yaw.peer.client.role === 'viewer', 'Yaw to become a viewer');
    const fileId = [...readManifest(ama.roomDoc)].find(([, entry]) => entry.path === 'app.js')?.[0];
    assert.ok(fileId);

    const prompts: string[] = [];
    const replies = [
      CHANGE,
      'The thread is about add().',
      [
        'Added a version.',
        'FILE: app.js',
        '<<<<<<< SEARCH',
        'module.exports = { add };',
        '=======',
        'module.exports = { add, version: 1 };',
        '>>>>>>> REPLACE',
      ].join('\n'),
      [
        'Bumped the version.',
        'FILE: app.js',
        '<<<<<<< SEARCH',
        'module.exports = { add, version: 1 };',
        '=======',
        'module.exports = { add, version: 9 };',
        '>>>>>>> REPLACE',
      ].join('\n'),
    ];
    const state = await session.inviteAi(fakeModel(prompts, replies));
    assert.equal(state.name, 'Fake Model (AI)');
    await waitFor(() => ama.ai.state()?.aiId === state.aiId, 'everyone to see the AI');
    assert.equal(ama.ai.canAsk(), true);
    assert.equal(yaw.ai.canAsk(), false);
    assert.deepEqual(await yaw.ai.ask({ text: 'do something', fileId, lines: null }), {
      ok: false,
      error: 'forbidden',
    });

    const outcome = await ama.ai.ask({
      text: 'Make add() reject values that are not numbers. The key is in config.js.',
      fileId,
      lines: { start: 2, end: 3 },
    });
    assert.equal(outcome.ok, true);
    await waitFor(
      () =>
        [...session.suggestions.suggestions().values()].some(
          (item) => item.authorId === state.aiId,
        ),
      'the AI suggestion',
    );
    const [suggestionId, suggestion] =
      [...session.suggestions.suggestions()].find(([, item]) => item.authorId === state.aiId) ?? [];
    assert.ok(suggestionId !== undefined && suggestion !== undefined);
    assert.equal(suggestion.name, 'Fake Model (AI)');
    assert.equal(suggestion.original, '  return total;');

    const uri = vscode.Uri.file(join(root, 'app.js'));
    const document = await vscode.workspace.openTextDocument(uri);
    assert.equal(document.getText(), APP);
    await waitFor(
      () => ama.ai.messages().some(([, item]) => item.kind === 'reply'),
      'the reply to reach the guest',
    );
    const reply = ama.ai.messages().find(([, item]) => item.kind === 'reply')?.[1];
    assert.equal(reply?.text, 'Added a check so add() refuses things that are not numbers.');
    assert.deepEqual(reply.suggestionIds, [suggestionId]);
    assert.equal(
      session.presence.people().some((person) => person.isAi && person.name === 'Fake Model (AI)'),
      true,
    );

    await vscode.commands.executeCommand(COMMAND_IDS.acceptSuggestion, suggestionId);
    await waitFor(
      () => document.getText().includes("throw new Error('not a number');"),
      'the accepted AI change to land',
    );

    const hostUserId = readRoomMeta(ama.roomDoc)?.hostUserId ?? '';
    const text = await openSharedDoc(ama.peer, invite.roomId, hostUserId, fileId);
    ama.peer.client.send(
      'comment-op',
      invite.roomId,
      encodeFilePayload('comment-op', {
        requestId: 'c1',
        operation: {
          kind: 'add',
          fileId,
          start: toRelativePosition(text, 0),
          end: toRelativePosition(text, 10),
          body: '@AI what does this function do?',
        },
      }),
      hostUserId,
    );
    await waitFor(
      () =>
        [...readCommentThreads(ama.roomDoc).values()].some((thread) =>
          thread.comments.some(
            (comment) =>
              comment.userId === state.aiId && comment.body === 'The thread is about add().',
          ),
        ),
      'the AI to answer in the comment thread',
    );

    await vscode.commands.executeCommand(COMMAND_IDS.aiToggleDirect);
    assert.equal(session.ai.state()?.direct, true);
    await vscode.window.showTextDocument(document);
    await vscode.commands.executeCommand(COMMAND_IDS.aiAsk, 'Export a version from app.js');
    await waitFor(
      () => document.getText().includes('module.exports = { add, version: 1 };'),
      'the direct AI edit to land',
    );
    assert.equal(
      [...session.suggestions.suggestions().values()].some((item) => item.authorId === state.aiId),
      false,
    );

    const live = session.texts.at(document.uri)?.text;
    assert.ok(live);
    const locked = await session.locks.request({
      kind: 'add',
      fileId,
      ...lockPositions(live, { from: 0, to: live.length }),
      minutes: 15,
    });
    assert.equal(locked.ok, true);
    await vscode.commands.executeCommand(COMMAND_IDS.aiAsk, 'Bump the version in app.js');
    await waitFor(
      () =>
        session.ai.messages().some(([, item]) => item.text.includes('someone locked those lines')),
      'the AI to say the lines are locked',
    );
    assert.equal(document.getText().includes('version: 9'), false);

    assert.equal(prompts.length, 4);
    for (const prompt of prompts) {
      assert.equal(prompt.includes(SECRET), false);
      assert.equal(prompt.includes('protected_only_value_2718'), false);
      assert.equal(prompt.includes('API_TOKEN='), false);
      assert.equal(prompt.includes('.env'), false);
    }
    const [first = '', second = ''] = prompts;
    assert.equal(first.includes('Contents of app.js'), true);
    assert.equal(first.includes('Contents of config.js'), true);
    assert.equal(first.includes('••••[API_TOKEN]'), true);
    assert.equal(second.includes('what does this function do?'), true);

    session.removeAi();
    await waitFor(() => ama.ai.state() === null, 'the AI to leave for everyone');
    ama.ai.dispose();
    yaw.ai.dispose();
    ama.peer.client.close();
    yaw.peer.client.close();
  });

  it('creates, renames and deletes files once someone accepts, and remembers the conversation', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-ai-files-'));
    writeFileSync(join(root, 'app.js'), APP);
    writeFileSync(join(root, 'old.js'), 'module.exports = 1;\n');
    writeFileSync(join(root, 'unused.js'), 'module.exports = 2;\n');
    writeFileSync(join(root, '.env'), `API_TOKEN=${SECRET}\n`);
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
    const ai = new GuestAiRoom({
      roomId: invite.roomId,
      roomDoc,
      client: peer.client,
      userId: identity.userId,
      hostUserId: readRoomMeta(roomDoc)?.hostUserId ?? '',
    });
    const prompts: string[] = [];
    const replies = [
      [
        'I added a helper, renamed old.js and removed unused.js.',
        'CREATE FILE: lib/helper.js',
        '<<<<<<< CONTENT',
        'module.exports = (value) => value * 2;',
        '>>>>>>> END',
        'RENAME FILE: old.js -> legacy.js',
        'DELETE FILE: unused.js',
        'DELETE FILE: .env',
        'CREATE FILE: app.js',
        '<<<<<<< CONTENT',
        'overwrite',
        '>>>>>>> END',
        'CREATE FILE: ../outside.js',
        '<<<<<<< CONTENT',
        'outside',
        '>>>>>>> END',
      ].join('\n'),
      'Yes, the helper doubles a value.',
    ];
    const state = await session.inviteAi(fakeModel(prompts, replies));
    await waitFor(() => ai.state()?.aiId === state.aiId, 'the AI to arrive');
    assert.equal((await ai.ask({ text: 'Tidy up the files', fileId: null, lines: null })).ok, true);
    await waitFor(() => ai.files().size === 3, 'three file proposals');
    const reply = ai.messages().find(([, item]) => item.kind === 'reply')?.[1];
    assert.ok(reply?.text.includes('could not propose 3 file changes'));
    assert.equal(existsSync(join(root, 'lib', 'helper.js')), false);
    const byPath = (path: string) =>
      [...ai.files()].find(([, change]) => change.path === path)?.[0] ?? '';
    assert.equal(ai.canReview(), true);
    const helperId = byPath('lib/helper.js');
    assert.deepEqual(await ai.decide(helperId, true), { ok: true, askId: helperId });
    await waitFor(() => existsSync(join(root, 'lib', 'helper.js')), 'the new file on disk');
    assert.equal(
      readFileSync(join(root, 'lib', 'helper.js'), 'utf8'),
      'module.exports = (value) => value * 2;',
    );
    await waitFor(
      () => [...readManifest(roomDoc).values()].some((entry) => entry.path === 'lib/helper.js'),
      'the new file to be shared',
    );
    assert.equal((await ai.decide(byPath('old.js'), true)).ok, true);
    await waitFor(
      () => existsSync(join(root, 'legacy.js')) && !existsSync(join(root, 'old.js')),
      'the rename on disk',
    );
    assert.equal((await ai.decide(byPath('unused.js'), false)).ok, true);
    assert.equal(existsSync(join(root, 'unused.js')), true);
    await waitFor(() => ai.files().size === 0, 'no proposals left');
    const notices = ai
      .messages()
      .filter(([, item]) => item.kind === 'notice')
      .map(([, item]) => item.text);
    assert.equal(notices.length, 3);
    assert.ok(notices[2]?.includes('declined: delete unused.js'));

    assert.equal(
      (await ai.ask({ text: 'What does the helper do?', fileId: null, lines: null })).ok,
      true,
    );
    await waitFor(() => prompts.length === 2, 'the second request');
    const second = prompts[1] ?? '';
    assert.ok(second.includes('Conversation so far'));
    assert.ok(second.includes('Ama: Tidy up the files'));
    assert.ok(second.includes('I added a helper'));
    assert.equal(second.includes('Ama: What does the helper do?'), false);
    assert.equal(second.includes(SECRET), false);

    ai.dispose();
    peer.client.close();
  });

  it('connects a local model server with a key and answers through it', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const received: { url: string; auth: string | undefined; body: string }[] = [];
    const readBody = (request: IncomingMessage) =>
      new Promise<string>((resolve) => {
        let body = '';
        request.on('data', (chunk: Buffer) => {
          body += chunk.toString('utf8');
        });
        request.on('end', () => {
          resolve(body);
        });
      });
    const server = createServer((request, response) => {
      void readBody(request).then((body) => {
        received.push({ url: request.url ?? '', auth: request.headers.authorization, body });
        if (request.url === '/v1/models') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ data: [{ id: 'tiny-coder' }] }));
          return;
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const pieces = [
          'Exported a version.\n',
          'FILE: app.js\n<<<<<<< SEARCH\nmodule.exports = { add };\n=======\n',
          'module.exports = { add, version: 2 };\n>>>>>>> REPLACE\n',
        ];
        for (const content of pieces) {
          response.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
        }
        response.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;
    try {
      const count = await vscode.commands.executeCommand<number | null>(
        COMMAND_IDS.aiConnectProvider,
        { provider: 'local', url, key: 'local-secret-key' },
      );
      assert.equal(count, 1);
      const model = (await api.ai.availableModels()).find((item) => item.id === 'local:tiny-coder');
      assert.ok(model);
      assert.equal(model.vendor, 'your local model server, with your key');

      const root = mkdtempSync(join(tmpdir(), 'coedit-ai-local-'));
      writeFileSync(join(root, 'app.js'), APP);
      writeFileSync(join(root, '.env'), `API_TOKEN=${SECRET}\n`);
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
      const ai = new GuestAiRoom({
        roomId: invite.roomId,
        roomDoc,
        client: peer.client,
        userId: identity.userId,
        hostUserId: readRoomMeta(roomDoc)?.hostUserId ?? '',
      });
      const state = await session.inviteAi(model);
      assert.equal(state.name, 'tiny-coder (AI)');
      await waitFor(() => ai.state()?.aiId === state.aiId, 'the AI to arrive');
      const fileId = [...readManifest(roomDoc)].find(([, entry]) => entry.path === 'app.js')?.[0];
      assert.ok(fileId);
      assert.equal(
        (await ai.ask({ text: `Export a version. My token is ${SECRET}`, fileId, lines: null })).ok,
        true,
      );
      await waitFor(
        () =>
          [...session.suggestions.suggestions().values()].some(
            (item) =>
              item.authorId === state.aiId &&
              item.insert === 'module.exports = { add, version: 2 };',
          ),
        'the suggestion from the local model',
      );
      const chat = received.find((item) => item.url === '/v1/chat/completions');
      assert.ok(chat);
      assert.equal(chat.auth, 'Bearer local-secret-key');
      const sent = JSON.parse(chat.body) as { model: string; stream: boolean };
      assert.equal(sent.model, 'tiny-coder');
      assert.equal(sent.stream, true);
      assert.equal(chat.body.includes(SECRET), false);
      assert.equal(chat.body.includes('Contents of app.js'), true);
      ai.dispose();
      peer.client.close();
    } finally {
      await vscode.commands.executeCommand(COMMAND_IDS.aiDisconnectProvider, {
        provider: 'local',
      });
      server.close();
    }
    assert.equal(
      (await api.ai.availableModels()).some((item) => item.id.startsWith('local:')),
      false,
    );
  });

  it('keeps the AI out of every room when the relay policy forbids it, and limits providers', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const host = async (policy: unknown) => {
      const policed = await startLocalRelay({ policy });
      const root = mkdtempSync(join(tmpdir(), 'coedit-ai-policy-'));
      writeFileSync(join(root, 'app.js'), APP);
      const session = await api.sessions.host(
        folderShareRequest(vscode.Uri.file(root)),
        policed.serverUrl,
      );
      return { policed, session };
    };
    const forbidding = await host({ ai: { mode: 'forbid' } });
    try {
      assert.deepEqual(await forbidding.session.aiPolicy(), { mode: 'forbid', providers: [] });
      await assert.rejects(forbidding.session.inviteAi(fakeModel([], [])), {
        message: 'This relay does not allow AI in sessions.',
      });
      assert.equal(forbidding.session.ai.state(), null);
      const invite = parseInviteLink(linkOf(forbidding.session));
      assert.ok(invite);
      api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
      const identity = await signInPeer(forbidding.policed, 'Ama');
      const peer = await connectPeer(forbidding.policed, identity, invite.roomId, invite.key, {
        kind: 'invite',
        inviteToken: invite.inviteToken,
      });
      const roomDoc = new Y.Doc();
      peer.registry.register(invite.roomId, roomDoc);
      await peer.registry.whenSynced(invite.roomId);
      const ai = new GuestAiRoom({
        roomId: invite.roomId,
        roomDoc,
        client: peer.client,
        userId: identity.userId,
        hostUserId: readRoomMeta(roomDoc)?.hostUserId ?? '',
        timeoutMs: 1_500,
      });
      await assert.rejects(ai.ask({ text: 'hello', fileId: null, lines: null }), /did not answer/);
      ai.dispose();
      peer.client.close();
    } finally {
      api.sessions.end();
      await forbidding.policed.server.close();
    }
    const limiting = await host({ ai: { providers: ['local'] } });
    try {
      await assert.rejects(limiting.session.inviteAi(fakeModel([], [])), {
        message: 'This relay does not allow that AI provider.',
      });
      const state = await limiting.session.inviteAi({ ...fakeModel([], []), provider: 'local' });
      assert.equal(state.name, 'Fake Model (AI)');
    } finally {
      api.sessions.end();
      await limiting.policed.server.close();
    }
  });
});
