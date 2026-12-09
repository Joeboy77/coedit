import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  activeLocks,
  applyLockOperation,
  decodeFilePayload,
  editTouches,
  encodeFilePayload,
  keptLocks,
  MAX_LOCK_MINUTES,
  MAX_LOCKS,
  nextExpiry,
  rangesOverlap,
  readLocks,
  ROOM_MAPS,
  writeLocks,
  type Lock,
  type LockActor,
  type LockResolver,
} from '../src/index.js';

const host: LockActor = { userId: 'host', name: 'Host', role: 'host' };
const ama: LockActor = { userId: 'ama', name: 'Ama', role: 'editor' };
const kofi: LockActor = { userId: 'kofi', name: 'Kofi', role: 'editor' };
const yaw: LockActor = { userId: 'yaw', name: 'Yaw', role: 'viewer' };

function at(index: number) {
  return { item: { client: 1, clock: index }, assoc: 0 };
}

const resolver: LockResolver = {
  range: (_fileId, start, end) => ({ from: start.item?.clock ?? 0, to: end.item?.clock ?? 0 }),
};

function clock(now = 1_000) {
  let next = 0;
  return {
    now: () => now,
    newId: () => {
      next += 1;
      return `lock${String(next)}`;
    },
  };
}

function lockFor(
  locks: ReadonlyMap<string, Lock>,
  actor: LockActor,
  from: number,
  to: number,
  options: { fileId?: string; minutes?: number; now?: number } = {},
) {
  return applyLockOperation(
    locks,
    {
      kind: 'add',
      fileId: options.fileId ?? 'file1',
      start: at(from),
      end: at(to),
      minutes: options.minutes ?? 30,
    },
    actor,
    clock(options.now),
    resolver,
  );
}

describe('lock operations', () => {
  it('locks a range for its owner with an expiry', () => {
    const result = lockFor(new Map(), ama, 10, 20);
    expect(result.outcome).toEqual({ ok: true, lockId: 'lock1' });
    expect(result.locks.get('lock1')).toEqual({
      userId: 'ama',
      name: 'Ama',
      fileId: 'file1',
      start: at(10),
      end: at(20),
      createdAt: 1_000,
      expiresAt: 1_000 + 30 * 60_000,
    });
  });

  it('refuses viewers, empty ranges, overlaps and too many locks', () => {
    expect(lockFor(new Map(), yaw, 0, 5).outcome).toEqual({ ok: false, error: 'forbidden' });
    expect(lockFor(new Map(), ama, 5, 5).outcome).toEqual({ ok: false, error: 'invalid_range' });
    const unresolved = applyLockOperation(
      new Map(),
      { kind: 'add', fileId: 'file1', start: at(0), end: at(4), minutes: 5 },
      ama,
      clock(),
      { range: () => null },
    );
    expect(unresolved.outcome).toEqual({ ok: false, error: 'invalid_range' });
    const first = lockFor(new Map(), ama, 10, 20).locks;
    expect(lockFor(first, kofi, 15, 25).outcome).toEqual({ ok: false, error: 'overlaps' });
    expect(lockFor(first, ama, 5, 11).outcome).toEqual({ ok: false, error: 'overlaps' });
    expect(lockFor(first, kofi, 20, 30).outcome.ok).toBe(true);
    expect(lockFor(first, kofi, 0, 10).outcome.ok).toBe(true);
    expect(lockFor(first, kofi, 12, 18, { fileId: 'file2' }).outcome.ok).toBe(true);
    let many = new Map<string, Lock>();
    for (let index = 0; index < MAX_LOCKS; index += 1) {
      many.set(`lock${String(index)}`, {
        userId: 'ama',
        name: 'Ama',
        fileId: `f${String(index)}`,
        start: at(0),
        end: at(1),
        createdAt: 0,
        expiresAt: 10_000_000,
      });
    }
    expect(lockFor(many, kofi, 0, 1).outcome).toEqual({ ok: false, error: 'too_many' });
    many = activeLocks(many, 20_000_000);
    expect(lockFor(many, kofi, 0, 1, { now: 20_000_000 }).outcome.ok).toBe(true);
  });

  it('ignores expired locks when checking overlaps', () => {
    const first = lockFor(new Map(), ama, 10, 20, { minutes: 1 }).locks;
    const later = lockFor(first, kofi, 10, 20, { now: 1_000 + 60_000 });
    expect(later.outcome.ok).toBe(true);
    expect([...later.locks.values()].map((lock) => lock.userId)).toEqual(['kofi']);
  });

  it('lets the owner or the host release a lock, and no one else', () => {
    const locked = lockFor(new Map(), ama, 0, 10).locks;
    const release = (actor: LockActor, lockId = 'lock1') =>
      applyLockOperation(locked, { kind: 'release', lockId }, actor, clock(), resolver);
    expect(release(kofi).outcome).toEqual({ ok: false, error: 'forbidden' });
    expect(release(kofi).locks.size).toBe(1);
    expect(release(ama, 'missing').outcome).toEqual({ ok: false, error: 'not_found' });
    expect(release(ama).outcome).toEqual({ ok: true, lockId: 'lock1' });
    expect(release(ama).locks.size).toBe(0);
    expect(release(host).locks.size).toBe(0);
  });
});

describe('lock ranges', () => {
  it('blocks deletions that overlap and insertions strictly inside', () => {
    const range = { from: 10, to: 20 };
    expect(editTouches(range, { offset: 10, deleteLength: 0 })).toBe(false);
    expect(editTouches(range, { offset: 20, deleteLength: 0 })).toBe(false);
    expect(editTouches(range, { offset: 11, deleteLength: 0 })).toBe(true);
    expect(editTouches(range, { offset: 5, deleteLength: 5 })).toBe(false);
    expect(editTouches(range, { offset: 5, deleteLength: 6 })).toBe(true);
    expect(editTouches(range, { offset: 19, deleteLength: 3 })).toBe(true);
    expect(editTouches(range, { offset: 20, deleteLength: 3 })).toBe(false);
    expect(editTouches(range, { offset: 0, deleteLength: 40 })).toBe(true);
  });

  it('compares ranges as half-open intervals', () => {
    expect(rangesOverlap({ from: 0, to: 5 }, { from: 5, to: 9 })).toBe(false);
    expect(rangesOverlap({ from: 0, to: 6 }, { from: 5, to: 9 })).toBe(true);
  });
});

describe('lock lifetime', () => {
  const locks = new Map<string, Lock>([
    [
      'a',
      {
        userId: 'ama',
        name: 'Ama',
        fileId: 'f',
        start: at(0),
        end: at(1),
        createdAt: 0,
        expiresAt: 500,
      },
    ],
    [
      'b',
      {
        userId: 'kofi',
        name: 'Kofi',
        fileId: 'f',
        start: at(2),
        end: at(3),
        createdAt: 0,
        expiresAt: 900,
      },
    ],
  ]);

  it('drops expired locks and locks whose owner left', () => {
    expect([...activeLocks(locks, 600).keys()]).toEqual(['b']);
    expect([...keptLocks(locks, 100, (userId) => userId === 'kofi').keys()]).toEqual(['b']);
    expect(keptLocks(locks, 1_000, () => true).size).toBe(0);
  });

  it('finds the next expiry', () => {
    expect(nextExpiry(locks)).toBe(500);
    expect(nextExpiry(new Map())).toBeNull();
  });

  it('caps the duration', () => {
    expect(() =>
      encodeFilePayload('lock-op', {
        requestId: 'r1',
        operation: {
          kind: 'add',
          fileId: 'file1',
          start: at(0),
          end: at(1),
          minutes: MAX_LOCK_MINUTES + 1,
        },
      }),
    ).toThrow();
  });
});

describe('the locks map', () => {
  it('round-trips locks and ignores invalid entries', () => {
    const roomDoc = new Y.Doc();
    const locks = lockFor(new Map(), ama, 0, 10).locks;
    writeLocks(roomDoc, locks);
    roomDoc.getMap<unknown>(ROOM_MAPS.locks).set('bad id!', locks.get('lock1'));
    roomDoc.getMap<unknown>(ROOM_MAPS.locks).set('lock9', { userId: 'x' });
    expect(readLocks(roomDoc)).toEqual(locks);
    writeLocks(roomDoc, new Map());
    expect(roomDoc.getMap(ROOM_MAPS.locks).size).toBe(0);
  });

  it('validates lock messages', () => {
    const request = {
      requestId: 'r1',
      operation: { kind: 'release' as const, lockId: 'lock1' },
    };
    expect(decodeFilePayload('lock-op', encodeFilePayload('lock-op', request))).toEqual(request);
    const refused = { requestId: 'r1', ok: false as const, error: 'overlaps' as const };
    expect(decodeFilePayload('lock-result', encodeFilePayload('lock-result', refused))).toEqual(
      refused,
    );
    expect(
      decodeFilePayload(
        'lock-result',
        new TextEncoder().encode(JSON.stringify({ requestId: 'r1', ok: false, error: 'nope' })),
      ),
    ).toBeNull();
  });
});
