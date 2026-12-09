import { idSchema, type Role } from '@coedit/protocol';
import type * as Y from 'yjs';
import { z } from 'zod';
import { relativePositionSchema } from '../presence/presenceState.js';
import { ROOM_MAPS } from '../roomDocument.js';

export const MAX_LOCKS = 200;
export const MAX_LOCK_MINUTES = 8 * 60;
export const LOCK_DURATIONS_MINUTES = [15, 30, 60, 120] as const;

export const LOCK_ERRORS = [
  'not_found',
  'forbidden',
  'too_many',
  'overlaps',
  'invalid_range',
] as const;
export type LockError = (typeof LOCK_ERRORS)[number];

export const lockSchema = z.strictObject({
  userId: idSchema,
  name: z.string().trim().min(1).max(64),
  fileId: idSchema,
  start: relativePositionSchema,
  end: relativePositionSchema,
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});

export const lockOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('add'),
    fileId: idSchema,
    start: relativePositionSchema,
    end: relativePositionSchema,
    minutes: z.number().int().min(1).max(MAX_LOCK_MINUTES),
  }),
  z.strictObject({ kind: z.literal('release'), lockId: idSchema }),
]);

export type Lock = z.infer<typeof lockSchema>;
export type LockOperation = z.infer<typeof lockOperationSchema>;

export interface LockActor {
  readonly userId: string;
  readonly name: string;
  readonly role: Role;
}

export type LockOutcome =
  | { readonly ok: true; readonly lockId: string }
  | { readonly ok: false; readonly error: LockError };

export interface LockClock {
  readonly now: () => number;
  readonly newId: () => string;
}

export interface OffsetRange {
  readonly from: number;
  readonly to: number;
}

export interface LockResolver {
  readonly range: (fileId: string, start: Lock['start'], end: Lock['end']) => OffsetRange | null;
}

export interface EditSpan {
  readonly offset: number;
  readonly deleteLength: number;
}

export function readLocks(roomDoc: Y.Doc): Map<string, Lock> {
  const locks = new Map<string, Lock>();
  for (const [lockId, value] of roomDoc.getMap<unknown>(ROOM_MAPS.locks)) {
    const parsed = lockSchema.safeParse(value);
    if (parsed.success && idSchema.safeParse(lockId).success && locks.size < MAX_LOCKS) {
      locks.set(lockId, parsed.data);
    }
  }
  return locks;
}

export function writeLocks(roomDoc: Y.Doc, locks: ReadonlyMap<string, Lock>): void {
  const map = roomDoc.getMap<unknown>(ROOM_MAPS.locks);
  roomDoc.transact(() => {
    for (const lockId of [...map.keys()]) {
      if (!locks.has(lockId)) {
        map.delete(lockId);
      }
    }
    for (const [lockId, lock] of locks) {
      const parsed = lockSchema.parse(lock);
      if (JSON.stringify(map.get(lockId)) !== JSON.stringify(parsed)) {
        map.set(lockId, parsed);
      }
    }
  });
}

export function activeLocks(locks: ReadonlyMap<string, Lock>, now: number): Map<string, Lock> {
  return new Map([...locks].filter(([, lock]) => lock.expiresAt > now));
}

export function keptLocks(
  locks: ReadonlyMap<string, Lock>,
  now: number,
  isPresent: (userId: string) => boolean,
): Map<string, Lock> {
  return new Map([...activeLocks(locks, now)].filter(([, lock]) => isPresent(lock.userId)));
}

export function nextExpiry(locks: ReadonlyMap<string, Lock>): number | null {
  let next: number | null = null;
  for (const lock of locks.values()) {
    next = next === null ? lock.expiresAt : Math.min(next, lock.expiresAt);
  }
  return next;
}

export function rangesOverlap(first: OffsetRange, second: OffsetRange): boolean {
  return first.from < second.to && second.from < first.to;
}

export function editTouches(range: OffsetRange, edit: EditSpan): boolean {
  if (edit.deleteLength > 0) {
    return edit.offset < range.to && edit.offset + edit.deleteLength > range.from;
  }
  return edit.offset > range.from && edit.offset < range.to;
}

export function applyLockOperation(
  locks: ReadonlyMap<string, Lock>,
  operation: LockOperation,
  actor: LockActor,
  clock: LockClock,
  resolver: LockResolver,
): { readonly locks: Map<string, Lock>; readonly outcome: LockOutcome } {
  const now = clock.now();
  const current = activeLocks(locks, now);
  const fail = (error: LockError) => ({
    locks: current,
    outcome: { ok: false, error } as const,
  });
  if (operation.kind === 'release') {
    const lock = current.get(operation.lockId);
    if (lock === undefined) {
      return fail('not_found');
    }
    if (lock.userId !== actor.userId && actor.role !== 'host') {
      return fail('forbidden');
    }
    const next = new Map(current);
    next.delete(operation.lockId);
    return { locks: next, outcome: { ok: true, lockId: operation.lockId } };
  }
  if (actor.role === 'viewer') {
    return fail('forbidden');
  }
  if (current.size >= MAX_LOCKS) {
    return fail('too_many');
  }
  const range = resolver.range(operation.fileId, operation.start, operation.end);
  if (range === null || range.from >= range.to) {
    return fail('invalid_range');
  }
  for (const other of current.values()) {
    if (other.fileId !== operation.fileId) {
      continue;
    }
    const otherRange = resolver.range(other.fileId, other.start, other.end);
    if (otherRange !== null && rangesOverlap(range, otherRange)) {
      return fail('overlaps');
    }
  }
  const lockId = clock.newId();
  const next = new Map(current);
  next.set(lockId, {
    userId: actor.userId,
    name: actor.name,
    fileId: operation.fileId,
    start: operation.start,
    end: operation.end,
    createdAt: now,
    expiresAt: now + operation.minutes * 60_000,
  });
  return { locks: next, outcome: { ok: true, lockId } };
}
