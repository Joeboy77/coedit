import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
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
    ];
    const state = session.inviteAi(fakeModel(prompts, replies));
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

    assert.equal(prompts.length, 3);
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
});
