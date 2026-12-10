import { Emitter, type Unsubscribe } from '../emitter.js';
import { decodeFilePayload, encodeFilePayload } from '../files/fileMessages.js';
import { ROOM_MAPS } from '../roomDocument.js';
import type { ReceivedMessage, RoomClient } from '../roomClient.js';
import {
  applyCommentOperation,
  readCommentThreads,
  writeCommentThreads,
  type CommentActor,
  type CommentOperation,
  type CommentOutcome,
  type CommentThread,
} from './commentRoom.js';
import { randomId, type Role } from '@coedit/protocol';
import type * as Y from 'yjs';

export const COMMENT_TIMEOUT_MS = 15_000;

export type CommentClient = Pick<RoomClient, 'send' | 'onMessage' | 'roleOf' | 'profileOf'>;

export interface CommentService {
  readonly onDidChange: Emitter<undefined>;
  readonly userId: string;
  readonly role: Role | null;
  threads(): Map<string, CommentThread>;
  request(operation: CommentOperation): Promise<CommentOutcome>;
  dispose(): void;
}

export interface CommentOptions {
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly client: CommentClient;
  readonly userId: string;
  readonly displayName: string;
  readonly newId?: () => string;
  readonly now?: () => number;
  readonly flush?: () => void;
}

abstract class RoomComments implements CommentService {
  readonly onDidChange = new Emitter<undefined>();
  protected readonly unsubscribes: Unsubscribe[] = [];
  protected disposed = false;

  constructor(protected readonly options: CommentOptions) {
    const map = options.roomDoc.getMap<unknown>(ROOM_MAPS.comments);
    const observer = (_event: Y.YMapEvent<unknown>, transaction: Y.Transaction): void => {
      this.changed(transaction.local);
    };
    map.observe(observer);
    this.unsubscribes.push(
      () => {
        map.unobserve(observer);
      },
      options.client.onMessage.on((message) => {
        if (message.docId === options.roomId && !this.disposed) {
          this.receive(message);
        }
      }),
    );
  }

  get userId(): string {
    return this.options.userId;
  }

  get role(): Role | null {
    return this.options.client.roleOf(this.options.userId);
  }

  threads(): Map<string, CommentThread> {
    return readCommentThreads(this.options.roomDoc);
  }

  abstract request(operation: CommentOperation): Promise<CommentOutcome>;

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.onDidChange.clear();
  }

  protected changed(_local: boolean): void {
    this.onDidChange.emit(undefined);
  }

  protected abstract receive(message: ReceivedMessage): void;
}

export class HostComments extends RoomComments {
  private current: Map<string, CommentThread>;

  constructor(options: CommentOptions) {
    super(options);
    this.current = readCommentThreads(options.roomDoc);
  }

  override get role(): Role {
    return 'host';
  }

  request(operation: CommentOperation): Promise<CommentOutcome> {
    return Promise.resolve(
      this.apply(operation, {
        userId: this.options.userId,
        name: this.options.displayName,
        role: 'host',
      }),
    );
  }

  replyAs(actor: CommentActor, threadId: string, body: string): CommentOutcome {
    return this.apply({ kind: 'reply', threadId, body }, actor);
  }

  protected override changed(local: boolean): void {
    if (!local && !this.disposed) {
      writeCommentThreads(this.options.roomDoc, this.current);
      return;
    }
    super.changed(local);
  }

  protected receive(message: ReceivedMessage): void {
    if (message.type !== 'comment-op') {
      return;
    }
    const payload = decodeFilePayload('comment-op', message.payload);
    const role = this.options.client.roleOf(message.from);
    if (payload === null || role === null) {
      return;
    }
    const outcome = this.apply(payload.operation, {
      userId: message.from,
      name: this.options.client.profileOf(message.from)?.name ?? 'Guest',
      role,
    });
    this.options.flush?.();
    this.options.client.send(
      'comment-result',
      this.options.roomId,
      encodeFilePayload('comment-result', { requestId: payload.requestId, ...outcome }),
      message.from,
    );
  }

  private apply(operation: CommentOperation, actor: CommentActor): CommentOutcome {
    const result = applyCommentOperation(this.current, operation, actor, {
      now: this.options.now ?? Date.now,
      newId: this.options.newId ?? (() => randomId()),
    });
    if (result.outcome.ok) {
      this.current = result.threads;
      writeCommentThreads(this.options.roomDoc, this.current);
    }
    return result.outcome;
  }
}

interface Pending {
  readonly resolve: (outcome: CommentOutcome) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class GuestComments extends RoomComments {
  private readonly pending = new Map<string, Pending>();

  constructor(
    options: CommentOptions,
    private readonly hostUserId: string,
    private readonly timeoutMs = COMMENT_TIMEOUT_MS,
  ) {
    super(options);
  }

  request(operation: CommentOperation): Promise<CommentOutcome> {
    const requestId = (this.options.newId ?? (() => randomId()))();
    return new Promise<CommentOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('The host did not answer. Your comment was not saved.'));
      }, this.timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      this.options.client.send(
        'comment-op',
        this.options.roomId,
        encodeFilePayload('comment-op', { requestId, operation }),
        this.hostUserId,
      );
    });
  }

  override dispose(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('The session ended before the host answered.'));
    }
    this.pending.clear();
    super.dispose();
  }

  protected receive(message: ReceivedMessage): void {
    if (message.type !== 'comment-result' || message.from !== this.hostUserId) {
      return;
    }
    const payload = decodeFilePayload('comment-result', message.payload);
    const pending = payload === null ? undefined : this.pending.get(payload.requestId);
    if (payload === null || pending === undefined) {
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(payload.requestId);
    pending.resolve(
      payload.ok ? { ok: true, threadId: payload.threadId } : { ok: false, error: payload.error },
    );
  }
}
