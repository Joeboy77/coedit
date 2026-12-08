import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeFilePayload,
  encodeFilePayload,
  Presence,
  readCommentThreads,
  readManifest,
  readRoomMeta,
  ROOM_MAPS,
  writeManifestEntry,
  writeRoomMeta,
  type FilePayload,
} from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { HostComments } from '../../src/comments/commentService.js';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { toRelativePosition } from '../../src/presence/positions.js';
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

const APP = 'export function load() {\n  return read();\n}\n';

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

interface Member {
  readonly peer: Peer;
  readonly userId: string;
  readonly roomDoc: Y.Doc;
  comment(
    operation: FilePayload<'comment-op'>['operation'],
  ): Promise<FilePayload<'comment-result'>>;
}

async function joinRoom(link: string, name: string, hostUserId: () => string): Promise<Member> {
  const invite = parseInviteLink(link);
  assert.ok(invite);
  const identity = await signInPeer(relay, name);
  const peer = await connectPeer(relay, identity, invite.roomId, invite.key, {
    kind: 'invite',
    inviteToken: invite.inviteToken,
  });
  const roomDoc = new Y.Doc();
  peer.registry.register(invite.roomId, roomDoc);
  await peer.registry.whenSynced(invite.roomId);
  const results = new Map<string, FilePayload<'comment-result'>>();
  peer.client.onMessage.on((message) => {
    if (message.type === 'comment-result') {
      const payload = decodeFilePayload('comment-result', message.payload);
      if (payload !== null) {
        results.set(payload.requestId, payload);
      }
    }
  });
  return {
    peer,
    userId: identity.userId,
    roomDoc,
    comment: async (operation) => {
      const requestId = randomId();
      peer.client.send(
        'comment-op',
        invite.roomId,
        encodeFilePayload('comment-op', { requestId, operation }),
        hostUserId(),
      );
      await waitFor(() => results.has(requestId), 'the host to answer the comment');
      const result = results.get(requestId);
      assert.ok(result);
      return result;
    },
  };
}

describe('comment threads', () => {
  it('anchors threads to code, lets viewers reply and keeps the host in charge', async () => {
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-comments-'));
    writeFileSync(join(root, 'app.ts'), APP);
    const approvals = answerJoinsWith({ accept: true, role: 'editor' });
    api.setApprovals(approvals);
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const hostId = (): string => readRoomMeta(editor.roomDoc)?.hostUserId ?? '';
    const editor = await joinRoom(linkOf(session), 'Ama', hostId);
    api.setApprovals(answerJoinsWith({ accept: true, role: 'viewer' }));
    const viewer = await joinRoom(linkOf(session), 'Yaw', hostId);

    const uri = vscode.Uri.file(join(root, 'app.ts'));
    const document = await vscode.workspace.openTextDocument(uri);
    const textEditor = await vscode.window.showTextDocument(document);
    await waitFor(() => session.texts.at(uri) !== null, 'the file to be shared');
    const threadId = await api.comments.addComment(
      uri,
      new vscode.Range(1, 2, 1, 15),
      'Why is this not awaited?',
    );
    await waitFor(() => api.comments.threadsAt(uri).length === 1, 'the thread in VS Code');
    await waitFor(
      () => readCommentThreads(viewer.roomDoc).get(threadId)?.comments.length === 1,
      'the viewer to see the thread',
    );

    const replied = await viewer.comment({ kind: 'reply', threadId, body: 'Good question.' });
    assert.equal(replied.ok, true);
    await waitFor(
      () => api.comments.threadsAt(uri)[0]?.comments.length === 2,
      'the viewer reply in VS Code',
    );
    const shown = api.comments.threadsAt(uri)[0];
    assert.ok(shown);
    assert.equal(shown.label, `${session.presence.people()[0]?.name ?? ''} · 1 reply`);
    assert.equal(shown.comments[1]?.author.name, 'Yaw');
    assert.equal(shown.range?.start.line, 1);

    const typed = await textEditor.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), '// one\n// two\n// three\n');
    });
    assert.ok(typed);
    await waitFor(() => shown.range?.start.line === 4, 'the thread to move with its code');
    assert.equal(shown.range.start.character, 2);

    const refused = await viewer.comment({ kind: 'resolve', threadId, resolved: true });
    assert.deepEqual(refused, { requestId: refused.requestId, ok: false, error: 'forbidden' });
    const editorResolved = await editor.comment({ kind: 'resolve', threadId, resolved: true });
    assert.equal(editorResolved.ok, true);
    await waitFor(
      () => shown.state === vscode.CommentThreadState.Resolved,
      'the thread to show as resolved',
    );
    await vscode.commands.executeCommand(COMMAND_IDS.commentReopen, shown);
    await waitFor(
      () => shown.state === vscode.CommentThreadState.Unresolved,
      'the host to reopen the thread',
    );

    const reply = shown.comments[1];
    assert.ok(reply);
    assert.equal(reply.contextValue, 'coedit.deletable');
    const ownDelete = await editor.comment({
      kind: 'delete',
      threadId,
      commentId: readCommentThreads(editor.roomDoc).get(threadId)?.comments[1]?.id ?? '',
    });
    assert.equal(ownDelete.ok, false);

    editor.roomDoc.getMap(ROOM_MAPS.comments).delete(threadId);
    editor.peer.registry.flush();
    await waitFor(
      () => readCommentThreads(editor.roomDoc).has(threadId),
      'the host to restore the thread a guest deleted',
    );

    await vscode.commands.executeCommand(COMMAND_IDS.commentDelete, reply);
    await waitFor(() => shown.comments.length === 1, 'the host to delete the reply');
    await vscode.commands.executeCommand(COMMAND_IDS.commentDelete, shown.comments[0]);
    await waitFor(() => api.comments.threadsAt(uri).length === 0, 'the thread to be deleted');
    editor.peer.client.close();
    viewer.peer.client.close();
  });

  it('lets a VS Code guest comment and brings them to the host', async function () {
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
    const lines = Array.from({ length: 200 }, (_, index) => `line ${String(index)}`).join('\n');
    writeManifestEntry(roomDoc, fileId, {
      path: 'long.txt',
      kind: 'text',
      size: lines.length,
      readOnly: false,
      protected: false,
    });
    const fileDoc = new Y.Doc();
    const hostText = fileDoc.getText('content');
    hostText.insert(0, lines);
    host.registry.register(room.roomId, roomDoc);
    host.registry.register(fileId, fileDoc);
    const hostComments = new HostComments({
      roomId: room.roomId,
      roomDoc,
      client: host.client,
      userId: identity.userId,
      displayName: 'Headless Host',
      flush: () => {
        host.registry.flush();
      },
    });

    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    const document = await guestDocument(session);
    await vscode.window.showTextDocument(document);
    assert.equal([...readManifest(roomDoc).keys()][0], fileId);

    const threadId = await api.comments.addComment(
      document.uri,
      new vscode.Range(3, 0, 3, 6),
      'Guest note',
    );
    assert.equal(hostComments.threads().get(threadId)?.comments[0]?.body, 'Guest note');
    await waitFor(() => api.comments.threadsAt(document.uri).length === 1, 'the guest thread');

    const lineStart = lines.split('\n').slice(0, 150).join('\n').length + 1;
    const presence = new Presence(
      roomDoc,
      identity.userId,
      {
        user: { id: identity.userId, name: 'Headless Host' },
        fileId,
        selections: [
          {
            anchor: toRelativePosition(hostText, lineStart),
            head: toRelativePosition(hostText, lineStart),
          },
        ],
        visible: {
          start: toRelativePosition(hostText, lineStart),
          end: toRelativePosition(hostText, lineStart + 100),
        },
        following: null,
        typingAt: null,
      },
      {
        send: (payload, to) => {
          host.client.send('awareness', room.roomId, payload, to);
        },
      },
    );
    host.client.onMessage.on((message) => {
      if (message.type === 'awareness') {
        presence.handleMessage(message.from, message.payload);
      }
    });
    await waitFor(
      () => session.presence.people().some((person) => person.userId === identity.userId),
      'the guest to see the host',
    );
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    host.client.send('follow-me', room.roomId, encodeFilePayload('follow-me', {}));
    await waitFor(
      () => session.presence.follow.following === identity.userId,
      'the guest to follow the host',
    );
    await waitFor(() => {
      const top = vscode.window.activeTextEditor?.visibleRanges[0]?.start.line;
      return top !== undefined && top <= 150 && 150 - top <= 10;
    }, 'the guest to be brought to line 150');

    hostComments.dispose();
    presence.dispose();
    host.client.close();
    await waitFor(() => api.sessions.current === null, 'the session to end');
  });
});
