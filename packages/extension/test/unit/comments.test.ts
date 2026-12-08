import {
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  ROOM_MAPS,
  type ReceivedMessage,
} from '@coedit/core';
import type { Role } from '@coedit/protocol';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  GuestComments,
  HostComments,
  type CommentClient,
} from '../../src/comments/commentService.js';
import {
  commentErrorText,
  lineColumnAt,
  offsetAt,
  threadSummary,
} from '../../src/comments/commentText.js';

const position = { item: { client: 1, clock: 0 }, assoc: 0 };

interface Sent {
  readonly type: string;
  readonly payload: Uint8Array;
  readonly to: string | undefined;
}

function fakeClient(roles: Record<string, Role>) {
  const onMessage = new Emitter<ReceivedMessage>();
  const sent: Sent[] = [];
  const client: CommentClient = {
    onMessage,
    send: (type, _docId, payload, to) => {
      sent.push({ type, payload, to });
    },
    roleOf: (userId) => roles[userId] ?? null,
    profileOf: (userId) => (userId in roles ? { name: `Name ${userId}`, github: null } : null),
  };
  return { client, onMessage, sent };
}

function counter() {
  let next = 0;
  return () => {
    next += 1;
    return `id${String(next)}`;
  };
}

describe('HostComments', () => {
  it('applies its own and guests’ operations, answers guests and reverts foreign writes', async () => {
    const roomDoc = new Y.Doc();
    const { client, onMessage, sent } = fakeClient({ host: 'host', yaw: 'viewer' });
    let flushed = 0;
    const comments = new HostComments({
      roomId: 'room',
      roomDoc,
      client,
      userId: 'host',
      displayName: 'Host',
      newId: counter(),
      now: () => 5,
      flush: () => {
        flushed += 1;
      },
    });
    expect(comments.role).toBe('host');
    expect(comments.userId).toBe('host');
    let changes = 0;
    comments.onDidChange.on(() => {
      changes += 1;
    });
    expect(
      await comments.request({
        kind: 'add',
        fileId: 'f1',
        start: position,
        end: position,
        body: 'Hi',
      }),
    ).toEqual({ ok: true, threadId: 'id1' });
    expect(changes).toBe(1);

    onMessage.emit({
      type: 'comment-op',
      docId: 'room',
      directed: true,
      from: 'yaw',
      payload: encodeFilePayload('comment-op', {
        requestId: 'r1',
        operation: { kind: 'reply', threadId: 'id1', body: 'Viewer reply' },
      }),
    });
    expect(flushed).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe('yaw');
    expect(decodeFilePayload('comment-result', sent[0]?.payload ?? new Uint8Array())).toEqual({
      requestId: 'r1',
      ok: true,
      threadId: 'id1',
    });
    expect(comments.threads().get('id1')?.comments[1]?.name).toBe('Name yaw');

    for (const message of [
      { type: 'comment-op' as const, from: 'stranger' },
      { type: 'run-stop' as const, from: 'yaw' },
    ]) {
      onMessage.emit({ ...message, docId: 'room', directed: true, payload: new Uint8Array() });
    }
    expect(sent).toHaveLength(1);

    const foreign = new Y.Doc();
    Y.applyUpdate(foreign, Y.encodeStateAsUpdate(roomDoc));
    foreign.getMap(ROOM_MAPS.comments).delete('id1');
    Y.applyUpdate(roomDoc, Y.encodeStateAsUpdate(foreign));
    expect(comments.threads().has('id1')).toBe(true);
    comments.dispose();
    comments.dispose();
  });
});

describe('GuestComments', () => {
  it('asks the host, accepts answers only from the host, and times out', async () => {
    const roomDoc = new Y.Doc();
    const { client, onMessage, sent } = fakeClient({ host: 'host', ama: 'editor' });
    const comments = new GuestComments(
      { roomId: 'room', roomDoc, client, userId: 'ama', displayName: 'Ama', newId: counter() },
      'host',
      50,
    );
    expect(comments.role).toBe('editor');
    const pending = comments.request({ kind: 'resolve', threadId: 't1', resolved: true });
    expect(sent[0]?.type).toBe('comment-op');
    expect(sent[0]?.to).toBe('host');
    const answer = (from: string, requestId: string) => {
      onMessage.emit({
        type: 'comment-result',
        docId: 'room',
        directed: true,
        from,
        payload: encodeFilePayload('comment-result', { requestId, ok: false, error: 'forbidden' }),
      });
    };
    answer('ama', 'id1');
    answer('host', 'other');
    answer('host', 'id1');
    await expect(pending).resolves.toEqual({ ok: false, error: 'forbidden' });
    onMessage.emit({
      type: 'comment-result',
      docId: 'room',
      directed: true,
      from: 'host',
      payload: new Uint8Array(),
    });
    await expect(
      comments.request({ kind: 'resolve', threadId: 't1', resolved: false }),
    ).rejects.toThrow('did not answer');
    const ended = comments.request({ kind: 'resolve', threadId: 't1', resolved: false });
    comments.dispose();
    await expect(ended).rejects.toThrow('session ended');
  });
});

describe('comment text', () => {
  it('converts offsets to lines and back', () => {
    const content = 'ab\ncde\n\nf';
    expect(lineColumnAt(content, 0)).toEqual({ line: 0, character: 0 });
    expect(lineColumnAt(content, 4)).toEqual({ line: 1, character: 1 });
    expect(lineColumnAt(content, 7)).toEqual({ line: 2, character: 0 });
    expect(lineColumnAt(content, 99)).toEqual({ line: 3, character: 1 });
    expect(offsetAt(content, { line: 1, character: 1 })).toBe(4);
    expect(offsetAt(content, { line: 1, character: 50 })).toBe(6);
    expect(offsetAt(content, { line: 9, character: 0 })).toBe(content.length);
    for (let offset = 0; offset <= content.length; offset += 1) {
      expect(offsetAt(content, lineColumnAt(content, offset))).toBe(offset);
    }
  });

  it('summarises threads and explains errors', () => {
    const comment = { id: 'c', userId: 'u', name: 'Ama', body: 'b', createdAt: 0 };
    const thread = {
      fileId: 'f',
      start: position,
      end: position,
      resolved: false,
      comments: [comment],
    };
    expect(threadSummary(thread)).toBe('Ama');
    expect(threadSummary({ ...thread, resolved: true, comments: [comment, comment] })).toBe(
      'Ama · 1 reply · resolved',
    );
    expect(threadSummary({ ...thread, comments: [comment, comment, comment] })).toBe(
      'Ama · 2 replies',
    );
    expect(commentErrorText('forbidden')).toContain('author or the host');
  });
});
