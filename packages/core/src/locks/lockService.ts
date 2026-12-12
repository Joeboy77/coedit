import { randomId, type Role } from '@coedit/protocol';
import type * as Y from 'yjs';
import type { AppliedUpdate } from '../docRegistry.js';
import { Emitter, type Unsubscribe } from '../emitter.js';
import { decodeFilePayload, encodeFilePayload } from '../files/fileMessages.js';
import { LOCAL_ORIGIN, REMOTE_ORIGIN } from '../origins.js';
import { toAbsoluteIndex, toRelativePosition } from '../presence/positions.js';
import type { ReceivedMessage, RoomClient } from '../roomClient.js';
import { ROOM_MAPS } from '../roomDocument.js';
import {
  activeLocks,
  applyLockOperation,
  editTouches,
  keptLocks,
  nextExpiry,
  readLocks,
  writeLocks,
  type EditSpan,
  type Lock,
  type LockActor,
  type LockOperation,
  type LockOutcome,
  type OffsetRange,
} from './lockRoom.js';

export const LOCK_TIMEOUT_MS = 15_000;
export const LOCK_END_ASSOC = -1;

export type LockClient = Pick<
  RoomClient,
  'send' | 'onMessage' | 'roleOf' | 'profileOf' | 'participants' | 'onParticipantLeft'
>;

export interface LockService {
  readonly onDidChange: Emitter<undefined>;
  readonly userId: string;
  readonly role: Role | null;
  locks(): Map<string, Lock>;
  rangeOf(lock: Lock): OffsetRange | null;
  lockAt(fileId: string, edit: EditSpan): Lock | null;
  request(operation: LockOperation): Promise<LockOutcome>;
  dispose(): void;
}

export interface LockOptions {
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly client: LockClient;
  readonly userId: string;
  readonly displayName: string;
  readonly textOf: (fileId: string) => Y.Text | null;
  readonly now?: () => number;
  readonly newId?: () => string;
}

export function lockRange(text: Y.Text, lock: Pick<Lock, 'start' | 'end'>): OffsetRange | null {
  const from = toAbsoluteIndex(text, lock.start);
  const to = toAbsoluteIndex(text, lock.end);
  return from === null || to === null ? null : { from, to };
}

export function lockPositions(text: Y.Text, range: OffsetRange): Pick<Lock, 'start' | 'end'> {
  return {
    start: toRelativePosition(text, range.from),
    end: toRelativePosition(text, range.to, LOCK_END_ASSOC),
  };
}

abstract class RoomLocks implements LockService {
  readonly onDidChange = new Emitter<undefined>();
  protected readonly unsubscribes: Unsubscribe[] = [];
  protected disposed = false;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(protected readonly options: LockOptions) {
    const map = options.roomDoc.getMap<unknown>(ROOM_MAPS.locks);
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

  protected now(): number {
    return (this.options.now ?? Date.now)();
  }

  locks(): Map<string, Lock> {
    return activeLocks(readLocks(this.options.roomDoc), this.now());
  }

  rangeOf(lock: Lock): OffsetRange | null {
    const text = this.options.textOf(lock.fileId);
    return text === null ? null : lockRange(text, lock);
  }

  lockAt(fileId: string, edit: EditSpan): Lock | null {
    return this.lockAgainst(this.options.userId, fileId, edit);
  }

  lockAgainst(userId: string, fileId: string, edit: EditSpan): Lock | null {
    for (const lock of this.locks().values()) {
      if (lock.fileId !== fileId || lock.userId === userId) {
        continue;
      }
      const range = this.rangeOf(lock);
      if (range !== null && editTouches(range, edit)) {
        return lock;
      }
    }
    return null;
  }

  abstract request(operation: LockOperation): Promise<LockOutcome>;

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.expiryTimer !== null) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.onDidChange.clear();
  }

  protected changed(_local: boolean): void {
    this.scheduleExpiry();
    this.onDidChange.emit(undefined);
  }

  protected expired(): void {
    this.onDidChange.emit(undefined);
  }

  protected scheduleExpiry(): void {
    if (this.expiryTimer !== null) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    const next = nextExpiry(this.locks());
    if (next === null || this.disposed) {
      return;
    }
    this.expiryTimer = setTimeout(
      () => {
        this.expiryTimer = null;
        if (!this.disposed) {
          this.expired();
          this.scheduleExpiry();
        }
      },
      Math.max(0, next - this.now()) + 1,
    );
  }

  protected abstract receive(message: ReceivedMessage): void;
}

export interface HostLockOptions extends LockOptions {
  readonly load: (fileId: string) => Promise<Y.Text | null>;
  readonly applied: Emitter<AppliedUpdate>;
  readonly textChanged: {
    on(
      listener: (change: { readonly fileId: string; readonly origin: unknown }) => void,
    ): Unsubscribe;
  };
  readonly flush?: () => void;
  readonly onReverted?: (lock: Lock, from: string) => void;
}

export class HostLocks extends RoomLocks {
  private current: Map<string, Lock>;
  private readonly contents = new Map<string, string>();

  constructor(private readonly host: HostLockOptions) {
    super(host);
    this.current = activeLocks(readLocks(host.roomDoc), this.now());
    this.unsubscribes.push(
      host.client.onParticipantLeft.on(() => {
        this.prune();
      }),
      host.applied.on((applied) => {
        this.enforce(applied);
      }),
      host.textChanged.on((change) => {
        if (change.origin !== REMOTE_ORIGIN) {
          this.remember(change.fileId);
        }
      }),
    );
    this.rememberAll();
    this.scheduleExpiry();
  }

  override get role(): Role {
    return 'host';
  }

  request(operation: LockOperation): Promise<LockOutcome> {
    return this.apply(operation, {
      userId: this.options.userId,
      name: this.options.displayName,
      role: 'host',
    });
  }

  protected override changed(local: boolean): void {
    if (!local && !this.disposed) {
      writeLocks(this.options.roomDoc, this.current);
      return;
    }
    super.changed(local);
  }

  protected override expired(): void {
    this.prune();
  }

  protected receive(message: ReceivedMessage): void {
    if (message.type !== 'lock-op') {
      return;
    }
    const payload = decodeFilePayload('lock-op', message.payload);
    const role = this.options.client.roleOf(message.from);
    if (payload === null || role === null) {
      return;
    }
    void this.apply(payload.operation, {
      userId: message.from,
      name: this.options.client.profileOf(message.from)?.name ?? 'Guest',
      role,
    }).then((outcome) => {
      if (this.disposed) {
        return;
      }
      this.host.flush?.();
      this.options.client.send(
        'lock-result',
        this.options.roomId,
        encodeFilePayload('lock-result', { requestId: payload.requestId, ...outcome }),
        message.from,
      );
    });
  }

  private async apply(operation: LockOperation, actor: LockActor): Promise<LockOutcome> {
    if (operation.kind === 'add') {
      await this.host.load(operation.fileId);
    }
    if (this.disposed) {
      return { ok: false, error: 'not_found' };
    }
    const result = applyLockOperation(
      this.current,
      operation,
      actor,
      { now: () => this.now(), newId: this.options.newId ?? (() => randomId()) },
      {
        range: (fileId, start, end) => {
          const text = this.options.textOf(fileId);
          return text === null ? null : lockRange(text, { start, end });
        },
      },
    );
    this.current = result.locks;
    writeLocks(this.options.roomDoc, this.current);
    if (result.outcome.ok && operation.kind === 'add') {
      this.remember(operation.fileId);
    }
    return result.outcome;
  }

  private prune(): void {
    if (this.disposed) {
      return;
    }
    const kept = keptLocks(
      this.current,
      this.now(),
      (userId) => userId === this.options.userId || this.options.client.participants.has(userId),
    );
    if (kept.size !== this.current.size) {
      this.current = kept;
      writeLocks(this.options.roomDoc, this.current);
    } else {
      this.onDidChange.emit(undefined);
      this.scheduleExpiry();
    }
  }

  private rememberAll(): void {
    for (const fileId of new Set([...this.current.values()].map((lock) => lock.fileId))) {
      this.remember(fileId);
    }
  }

  private remember(fileId: string): void {
    const text = this.options.textOf(fileId);
    if (text === null) {
      return;
    }
    const content = text.toJSON();
    for (const [lockId, lock] of this.current) {
      if (lock.fileId !== fileId) {
        continue;
      }
      const range = lockRange(text, lock);
      if (range !== null) {
        this.contents.set(lockId, content.slice(range.from, range.to));
      }
    }
  }

  private enforce(applied: AppliedUpdate): void {
    if (this.disposed) {
      return;
    }
    const text = this.options.textOf(applied.docId);
    if (text === null) {
      return;
    }
    const now = this.now();
    let moved = false;
    for (const [lockId, lock] of this.current) {
      if (lock.fileId !== applied.docId || lock.userId === applied.from || lock.expiresAt <= now) {
        continue;
      }
      const kept = this.contents.get(lockId);
      const range = lockRange(text, lock);
      if (kept === undefined || range === null) {
        continue;
      }
      if (text.toJSON().slice(range.from, range.to) === kept) {
        continue;
      }
      const doc = text.doc;
      const restore = (): void => {
        text.delete(range.from, range.to - range.from);
        text.insert(range.from, kept);
      };
      if (doc === null) {
        restore();
      } else {
        doc.transact(restore, LOCAL_ORIGIN);
      }
      this.current.set(lockId, {
        ...lock,
        ...lockPositions(text, { from: range.from, to: range.from + kept.length }),
      });
      moved = true;
      this.host.onReverted?.(lock, applied.from);
    }
    if (moved) {
      writeLocks(this.options.roomDoc, this.current);
    }
    this.remember(applied.docId);
  }
}

interface Pending {
  readonly resolve: (outcome: LockOutcome) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class GuestLocks extends RoomLocks {
  private readonly pending = new Map<string, Pending>();

  constructor(
    options: LockOptions,
    private readonly hostUserId: string,
    private readonly timeoutMs = LOCK_TIMEOUT_MS,
  ) {
    super(options);
    this.scheduleExpiry();
  }

  request(operation: LockOperation): Promise<LockOutcome> {
    const requestId = (this.options.newId ?? (() => randomId()))();
    return new Promise<LockOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('The host did not answer, so nothing was locked or released.'));
      }, this.timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      this.options.client.send(
        'lock-op',
        this.options.roomId,
        encodeFilePayload('lock-op', { requestId, operation }),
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
    if (message.type !== 'lock-result' || message.from !== this.hostUserId) {
      return;
    }
    const payload = decodeFilePayload('lock-result', message.payload);
    const pending = payload === null ? undefined : this.pending.get(payload.requestId);
    if (payload === null || pending === undefined) {
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(payload.requestId);
    pending.resolve(
      payload.ok ? { ok: true, lockId: payload.lockId } : { ok: false, error: payload.error },
    );
  }
}
