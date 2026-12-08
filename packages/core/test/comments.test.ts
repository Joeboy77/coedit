import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  applyCommentOperation,
  decodeFilePayload,
  encodeFilePayload,
  MAX_COMMENT_THREADS,
  MAX_COMMENTS_PER_THREAD,
  readCommentThreads,
  ROOM_MAPS,
  writeCommentThreads,
  type CommentActor,
  type CommentThread,
} from '../src/index.js';

const position = { item: { client: 1, clock: 0 }, assoc: 0 };
const host: CommentActor = { userId: 'host', name: 'Host', role: 'host' };
const ama: CommentActor = { userId: 'ama', name: 'Ama', role: 'editor' };
const yaw: CommentActor = { userId: 'yaw', name: 'Yaw', role: 'viewer' };

function clock() {
  let next = 0;
  return {
    now: () => 1_000,
    newId: () => {
      next += 1;
      return `id${String(next)}`;
    },
  };
}

function add(threads: ReadonlyMap<string, CommentThread>, actor: CommentActor, body = 'Why?') {
  return applyCommentOperation(
    threads,
    { kind: 'add', fileId: 'file1', start: position, end: position, body },
    actor,
    clock(),
  );
}

describe('comment operations', () => {
  it('lets anyone, viewers included, start and reply to threads', () => {
    const started = add(new Map(), yaw, '  Why is this async?  ');
    expect(started.outcome).toEqual({ ok: true, threadId: 'id1' });
    const thread = started.threads.get('id1');
    expect(thread?.comments).toEqual([
      { id: 'id2', userId: 'yaw', name: 'Yaw', body: 'Why is this async?', createdAt: 1_000 },
    ]);
    const resolved = applyCommentOperation(
      started.threads,
      { kind: 'resolve', threadId: 'id1', resolved: true },
      ama,
      clock(),
    );
    expect(resolved.threads.get('id1')?.resolved).toBe(true);
    const replied = applyCommentOperation(
      resolved.threads,
      { kind: 'reply', threadId: 'id1', body: 'It reads a file.' },
      ama,
      clock(),
    );
    expect(replied.threads.get('id1')?.resolved).toBe(false);
    expect(replied.threads.get('id1')?.comments.map((comment) => comment.userId)).toEqual([
      'yaw',
      'ama',
    ]);
  });

  it('lets viewers resolve only their own threads and only authors or the host delete', () => {
    const { threads } = add(new Map(), ama);
    expect(
      applyCommentOperation(
        threads,
        { kind: 'resolve', threadId: 'id1', resolved: true },
        yaw,
        clock(),
      ).outcome,
    ).toEqual({ ok: false, error: 'forbidden' });
    const withReply = applyCommentOperation(
      threads,
      { kind: 'reply', threadId: 'id1', body: 'me too' },
      yaw,
      clock(),
    ).threads;
    const replyId = withReply.get('id1')?.comments[1]?.id ?? '';
    expect(
      applyCommentOperation(
        withReply,
        { kind: 'delete', threadId: 'id1', commentId: replyId },
        ama,
        clock(),
      ).outcome,
    ).toEqual({ ok: false, error: 'forbidden' });
    const trimmed = applyCommentOperation(
      withReply,
      { kind: 'delete', threadId: 'id1', commentId: replyId },
      yaw,
      clock(),
    );
    expect(trimmed.threads.get('id1')?.comments).toHaveLength(1);
    const firstId = trimmed.threads.get('id1')?.comments[0]?.id ?? '';
    const gone = applyCommentOperation(
      trimmed.threads,
      { kind: 'delete', threadId: 'id1', commentId: firstId },
      host,
      clock(),
    );
    expect(gone.threads.has('id1')).toBe(false);
  });

  it('reports missing threads and comments and enforces limits', () => {
    const empty = new Map<string, CommentThread>();
    for (const operation of [
      { kind: 'reply', threadId: 'nope', body: 'x' },
      { kind: 'resolve', threadId: 'nope', resolved: true },
      { kind: 'delete', threadId: 'nope', commentId: 'c' },
    ] as const) {
      expect(applyCommentOperation(empty, operation, host, clock()).outcome).toEqual({
        ok: false,
        error: 'not_found',
      });
    }
    const { threads } = add(empty, host);
    expect(
      applyCommentOperation(
        threads,
        { kind: 'delete', threadId: 'id1', commentId: 'missing' },
        host,
        clock(),
      ).outcome,
    ).toEqual({ ok: false, error: 'not_found' });
    const full = new Map(
      Array.from({ length: MAX_COMMENT_THREADS }, (_, index) => [
        `t${String(index)}`,
        threads.get('id1'),
      ]),
    ) as Map<string, CommentThread>;
    expect(add(full, host).outcome).toEqual({ ok: false, error: 'too_many' });
    const thread = threads.get('id1');
    if (thread === undefined) {
      throw new Error('The thread was not added.');
    }
    const long = new Map([
      [
        'id1',
        {
          ...thread,
          comments: Array.from({ length: MAX_COMMENTS_PER_THREAD }, () => thread.comments[0]),
        },
      ],
    ]) as Map<string, CommentThread>;
    expect(
      applyCommentOperation(long, { kind: 'reply', threadId: 'id1', body: 'x' }, host, clock())
        .outcome,
    ).toEqual({ ok: false, error: 'too_many' });
  });
});

describe('comment storage and messages', () => {
  it('round-trips threads through the room document and skips malformed ones', () => {
    const doc = new Y.Doc();
    const { threads } = add(new Map(), host);
    writeCommentThreads(doc, threads);
    writeCommentThreads(doc, threads);
    expect(readCommentThreads(doc)).toEqual(threads);
    doc.getMap(ROOM_MAPS.comments).set('bad', { fileId: 'x' });
    doc.getMap(ROOM_MAPS.comments).set('bad id!', threads.get('id1'));
    expect([...readCommentThreads(doc).keys()]).toEqual(['id1']);
    writeCommentThreads(doc, new Map());
    expect(doc.getMap(ROOM_MAPS.comments).size).toBe(0);
  });

  it('validates follow and comment messages', () => {
    expect(decodeFilePayload('follow-me', encodeFilePayload('follow-me', {}))).toEqual({});
    const op = {
      requestId: 'r1',
      operation: { kind: 'reply' as const, threadId: 't1', body: 'ok' },
    };
    expect(decodeFilePayload('comment-op', encodeFilePayload('comment-op', op))).toEqual(op);
    expect(
      decodeFilePayload(
        'comment-result',
        encodeFilePayload('comment-result', { requestId: 'r1', ok: false, error: 'forbidden' }),
      ),
    ).toEqual({ requestId: 'r1', ok: false, error: 'forbidden' });
    const tooLong = new TextEncoder().encode(
      JSON.stringify({
        requestId: 'r1',
        operation: { kind: 'reply', threadId: 't', body: 'x'.repeat(10_001) },
      }),
    );
    expect(decodeFilePayload('comment-op', tooLong)).toBeNull();
    expect(decodeFilePayload('follow-me', new TextEncoder().encode('{"x":1}'))).toBeNull();
  });
});
