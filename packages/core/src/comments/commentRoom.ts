import { idSchema, type Role } from '@coedit/protocol';
import type * as Y from 'yjs';
import { z } from 'zod';
import { relativePositionSchema } from '../presence/presenceState.js';
import { ROOM_MAPS } from '../roomDocument.js';

export const MAX_COMMENT_LENGTH = 10_000;
export const MAX_COMMENTS_PER_THREAD = 200;
export const MAX_COMMENT_THREADS = 2_000;

export const COMMENT_ERRORS = ['not_found', 'forbidden', 'too_many'] as const;
export type CommentError = (typeof COMMENT_ERRORS)[number];

const bodySchema = z.string().trim().min(1).max(MAX_COMMENT_LENGTH);

export const commentSchema = z.strictObject({
  id: idSchema,
  userId: idSchema,
  name: z.string().trim().min(1).max(64),
  body: bodySchema,
  createdAt: z.number().int().nonnegative(),
});

export const commentThreadSchema = z.strictObject({
  fileId: idSchema,
  start: relativePositionSchema,
  end: relativePositionSchema,
  resolved: z.boolean(),
  comments: z.array(commentSchema).min(1).max(MAX_COMMENTS_PER_THREAD),
});

export const commentOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('add'),
    fileId: idSchema,
    start: relativePositionSchema,
    end: relativePositionSchema,
    body: bodySchema,
  }),
  z.strictObject({ kind: z.literal('reply'), threadId: idSchema, body: bodySchema }),
  z.strictObject({ kind: z.literal('resolve'), threadId: idSchema, resolved: z.boolean() }),
  z.strictObject({ kind: z.literal('delete'), threadId: idSchema, commentId: idSchema }),
]);

export type Comment = z.infer<typeof commentSchema>;
export type CommentThread = z.infer<typeof commentThreadSchema>;
export type CommentOperation = z.infer<typeof commentOperationSchema>;

export interface CommentActor {
  readonly userId: string;
  readonly name: string;
  readonly role: Role;
}

export type CommentOutcome =
  | { readonly ok: true; readonly threadId: string }
  | { readonly ok: false; readonly error: CommentError };

export interface CommentClock {
  readonly now: () => number;
  readonly newId: () => string;
}

export function readCommentThreads(roomDoc: Y.Doc): Map<string, CommentThread> {
  const threads = new Map<string, CommentThread>();
  for (const [threadId, value] of roomDoc.getMap<unknown>(ROOM_MAPS.comments)) {
    const parsed = commentThreadSchema.safeParse(value);
    if (parsed.success && idSchema.safeParse(threadId).success) {
      threads.set(threadId, parsed.data);
    }
  }
  return threads;
}

export function writeCommentThreads(
  roomDoc: Y.Doc,
  threads: ReadonlyMap<string, CommentThread>,
): void {
  const map = roomDoc.getMap<unknown>(ROOM_MAPS.comments);
  roomDoc.transact(() => {
    for (const threadId of [...map.keys()]) {
      if (!threads.has(threadId)) {
        map.delete(threadId);
      }
    }
    for (const [threadId, thread] of threads) {
      const parsed = commentThreadSchema.parse(thread);
      if (JSON.stringify(map.get(threadId)) !== JSON.stringify(parsed)) {
        map.set(threadId, parsed);
      }
    }
  });
}

function mayModerate(actor: CommentActor, comment: Comment): boolean {
  return actor.role === 'host' || actor.userId === comment.userId;
}

export function applyCommentOperation(
  threads: ReadonlyMap<string, CommentThread>,
  operation: CommentOperation,
  actor: CommentActor,
  clock: CommentClock,
): { readonly threads: Map<string, CommentThread>; readonly outcome: CommentOutcome } {
  const next = new Map(threads);
  const fail = (error: CommentError) => ({
    threads: new Map(threads),
    outcome: { ok: false, error } as const,
  });
  const comment = (body: string): Comment => ({
    id: clock.newId(),
    userId: actor.userId,
    name: actor.name,
    body: body.trim(),
    createdAt: clock.now(),
  });
  if (operation.kind === 'add') {
    if (threads.size >= MAX_COMMENT_THREADS) {
      return fail('too_many');
    }
    const threadId = clock.newId();
    next.set(threadId, {
      fileId: operation.fileId,
      start: operation.start,
      end: operation.end,
      resolved: false,
      comments: [comment(operation.body)],
    });
    return { threads: next, outcome: { ok: true, threadId } };
  }
  const thread = threads.get(operation.threadId);
  if (thread === undefined) {
    return fail('not_found');
  }
  switch (operation.kind) {
    case 'reply':
      if (thread.comments.length >= MAX_COMMENTS_PER_THREAD) {
        return fail('too_many');
      }
      next.set(operation.threadId, {
        ...thread,
        resolved: false,
        comments: [...thread.comments, comment(operation.body)],
      });
      break;
    case 'resolve': {
      const first = thread.comments[0];
      if (actor.role === 'viewer' && first?.userId !== actor.userId) {
        return fail('forbidden');
      }
      next.set(operation.threadId, { ...thread, resolved: operation.resolved });
      break;
    }
    case 'delete': {
      const index = thread.comments.findIndex((candidate) => candidate.id === operation.commentId);
      const target = thread.comments[index];
      if (target === undefined) {
        return fail('not_found');
      }
      if (!mayModerate(actor, target)) {
        return fail('forbidden');
      }
      if (index === 0) {
        next.delete(operation.threadId);
      } else {
        next.set(operation.threadId, {
          ...thread,
          comments: thread.comments.filter((candidate) => candidate.id !== operation.commentId),
        });
      }
      break;
    }
  }
  return { threads: next, outcome: { ok: true, threadId: operation.threadId } };
}
