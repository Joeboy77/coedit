import {
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  LOCAL_ORIGIN,
  readLocks,
  REMOTE_ORIGIN,
  ROOM_MAPS,
  type AppliedUpdate,
  type ReceivedMessage,
} from '@coedit/core';
import type { Role } from '@coedit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  GuestLocks,
  HostLocks,
  lockPositions,
  lockRange,
  type LockClient,
} from '../../src/locks/lockService.js';
import { durationLabel, lineSpan, lockErrorText, lockLabel } from '../../src/locks/lockText.js';

const SOURCE = 'function a() {\n  return 1;\n}\nfunction b() {\n  return 2;\n}\n';
const FUNCTION_B = { from: SOURCE.indexOf('function b'), to: SOURCE.length };

interface Sent {
  readonly type: string;
  readonly payload: Uint8Array;
  readonly to: string | undefined;
}

function fakeClient(roles: Record<string, Role>) {
  const onMessage = new Emitter<ReceivedMessage>();
  const onParticipantLeft = new Emitter<string>();
  const participants = new Set(Object.keys(roles));
  const sent: Sent[] = [];
  const client: LockClient = {
    onMessage,
    onParticipantLeft,
    participants,
    send: (type, _docId, payload, to) => {
      sent.push({ type, payload, to });
    },
    roleOf: (userId) => roles[userId] ?? null,
    profileOf: (userId) => (userId in roles ? { name: `Name ${userId}`, github: null } : null),
  };
  return { client, onMessage, onParticipantLeft, participants, sent };
}

function counter() {
  let next = 0;
  return () => {
    next += 1;
    return `lock${String(next)}`;
  };
}

function hostRoom(roles: Record<string, Role> = { host: 'host', ama: 'editor', kofi: 'editor' }) {
  const roomDoc = new Y.Doc();
  const fileDoc = new Y.Doc();
  const text = fileDoc.getText('content');
  text.insert(0, SOURCE);
  const applied = new Emitter<AppliedUpdate>();
  const textChanged = new Emitter<{ fileId: string; origin: unknown }>();
  const fake = fakeClient(roles);
  const reverted: string[] = [];
  let now = 1_000;
  const locks = new HostLocks({
    roomId: 'room',
    roomDoc,
    client: fake.client,
    userId: 'host',
    displayName: 'Host',
    textOf: (fileId) => (fileId === 'f1' ? text : null),
    load: (fileId) => Promise.resolve(fileId === 'f1' ? text : null),
    applied,
    textChanged,
    newId: counter(),
    now: () => now,
    onReverted: (lock, from) => {
      reverted.push(`${from} in ${lock.name}`);
    },
  });
  const guestDoc = new Y.Doc();
  Y.applyUpdate(guestDoc, Y.encodeStateAsUpdate(fileDoc));
  const guestText = guestDoc.getText('content');
  const fromGuest = (from: string, edit: () => void): void => {
    const before = Y.encodeStateVector(guestDoc);
    guestDoc.transact(edit);
    const update = Y.encodeStateAsUpdate(guestDoc, before);
    Y.applyUpdate(fileDoc, update, REMOTE_ORIGIN);
    applied.emit({ docId: 'f1', from, update });
    Y.applyUpdate(guestDoc, Y.encodeStateAsUpdate(fileDoc, Y.encodeStateVector(guestDoc)));
  };
  return {
    roomDoc,
    text,
    guestText,
    locks,
    fake,
    reverted,
    textChanged,
    fromGuest,
    setNow: (value: number) => {
      now = value;
    },
  };
}

function guestMessage(from: string, type: ReceivedMessage['type'], payload: Uint8Array) {
  return { type, docId: 'room', from, payload, directed: true } as ReceivedMessage;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('HostLocks', () => {
  it('reverts an edit inside someone else’s lock and keeps the rest of the update', async () => {
    const room = hostRoom();
    const outcome = await room.locks.request({
      kind: 'add',
      fileId: 'f1',
      ...lockPositions(room.text, FUNCTION_B),
      minutes: 30,
    });
    expect(outcome).toEqual({ ok: true, lockId: 'lock1' });
    room.fromGuest('kofi', () => {
      room.guestText.insert(SOURCE.indexOf('2;'), '4');
      room.guestText.insert(0, '// top\n');
    });
    expect(room.text.toJSON()).toBe(`// top\n${SOURCE}`);
    expect(room.guestText.toJSON()).toBe(`// top\n${SOURCE}`);
    expect(room.reverted).toEqual(['kofi in Host']);
    const lock = room.locks.locks().get('lock1');
    expect(lock === undefined ? null : lockRange(room.text, lock)).toEqual({
      from: FUNCTION_B.from + 7,
      to: FUNCTION_B.to + 7,
    });
  });

  it('restores a lock whose lines were deleted outright', async () => {
    const room = hostRoom();
    await room.locks.request({
      kind: 'add',
      fileId: 'f1',
      ...lockPositions(room.text, FUNCTION_B),
      minutes: 30,
    });
    room.fromGuest('kofi', () => {
      room.guestText.delete(0, room.guestText.length);
    });
    expect(room.text.toJSON()).toBe(SOURCE.slice(FUNCTION_B.from));
    room.fromGuest('kofi', () => {
      room.guestText.insert(room.guestText.length - 2, 'x');
    });
    expect(room.text.toJSON()).toBe(SOURCE.slice(FUNCTION_B.from));
  });

  it('lets the owner edit inside their lock and remembers the new text', async () => {
    const room = hostRoom();
    const { client, onMessage, sent } = room.fake;
    onMessage.emit(
      guestMessage(
        'ama',
        'lock-op',
        encodeFilePayload('lock-op', {
          requestId: 'r1',
          operation: {
            kind: 'add',
            fileId: 'f1',
            ...lockPositions(room.text, FUNCTION_B),
            minutes: 15,
          },
        }),
      ),
    );
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(sent[0]?.to).toBe('ama');
    expect(decodeFilePayload('lock-result', sent[0]?.payload ?? new Uint8Array())).toEqual({
      requestId: 'r1',
      ok: true,
      lockId: 'lock1',
    });
    expect(client.roleOf('ama')).toBe('editor');
    room.fromGuest('ama', () => {
      room.guestText.insert(SOURCE.indexOf('2;'), '4');
    });
    const edited = SOURCE.replace('2;', '42;');
    expect(room.text.toJSON()).toBe(edited);
    room.fromGuest('kofi', () => {
      room.guestText.insert(0, '// kofi\n');
    });
    expect(room.text.toJSON()).toBe(`// kofi\n${edited}`);
    expect(room.reverted).toEqual([]);
  });

  it('remembers the host’s own edits inside a guest’s lock', async () => {
    const room = hostRoom();
    room.fake.onMessage.emit(
      guestMessage(
        'ama',
        'lock-op',
        encodeFilePayload('lock-op', {
          requestId: 'r1',
          operation: {
            kind: 'add',
            fileId: 'f1',
            ...lockPositions(room.text, FUNCTION_B),
            minutes: 15,
          },
        }),
      ),
    );
    await vi.waitFor(() => {
      expect(room.locks.locks().size).toBe(1);
    });
    room.text.doc?.transact(() => {
      room.text.insert(SOURCE.indexOf('2;'), '9');
    }, LOCAL_ORIGIN);
    room.textChanged.emit({ fileId: 'f1', origin: LOCAL_ORIGIN });
    room.fromGuest('kofi', () => {
      room.guestText.insert(0, '// kofi\n');
    });
    expect(room.text.toJSON()).toBe(`// kofi\n${SOURCE.replace('2;', '92;')}`);
  });

  it('refuses viewers and overlaps, and lets only the owner or host release', async () => {
    const room = hostRoom({ host: 'host', ama: 'editor', kofi: 'editor', yaw: 'viewer' });
    const send = (from: string, requestId: string, operation: object): void => {
      room.fake.onMessage.emit(
        guestMessage(
          from,
          'lock-op',
          new TextEncoder().encode(JSON.stringify({ requestId, operation })),
        ),
      );
    };
    const results = async (count: number) => {
      await vi.waitFor(() => {
        expect(room.fake.sent).toHaveLength(count);
      });
      return room.fake.sent
        .map((sent) => decodeFilePayload('lock-result', sent.payload))
        .sort((first, second) => (first?.requestId ?? '').localeCompare(second?.requestId ?? ''));
    };
    const add = { kind: 'add', fileId: 'f1', ...lockPositions(room.text, FUNCTION_B), minutes: 5 };
    send('yaw', 'r1', add);
    send('ama', 'r2', add);
    await results(2);
    send('kofi', 'r3', add);
    send('kofi', 'r4', { kind: 'release', lockId: 'lock1' });
    send('stranger', 'r5', add);
    room.fake.onMessage.emit(guestMessage('kofi', 'lock-op', new Uint8Array([1, 2])));
    expect(await results(4)).toEqual([
      { requestId: 'r1', ok: false, error: 'forbidden' },
      { requestId: 'r2', ok: true, lockId: 'lock1' },
      { requestId: 'r3', ok: false, error: 'overlaps' },
      { requestId: 'r4', ok: false, error: 'forbidden' },
    ]);
    expect(await room.locks.request({ kind: 'release', lockId: 'lock1' })).toEqual({
      ok: true,
      lockId: 'lock1',
    });
    expect(room.locks.locks().size).toBe(0);
  });

  it('ends locks when their owner leaves or their time runs out, and undoes foreign writes', async () => {
    vi.useFakeTimers();
    const room = hostRoom();
    const first = { from: 0, to: SOURCE.indexOf('function b') };
    room.fake.onMessage.emit(
      guestMessage(
        'ama',
        'lock-op',
        encodeFilePayload('lock-op', {
          requestId: 'r1',
          operation: { kind: 'add', fileId: 'f1', ...lockPositions(room.text, first), minutes: 15 },
        }),
      ),
    );
    await vi.waitFor(() => {
      expect(room.locks.locks().size).toBe(1);
    });
    await room.locks.request({
      kind: 'add',
      fileId: 'f1',
      ...lockPositions(room.text, FUNCTION_B),
      minutes: 1,
    });
    let changes = 0;
    room.locks.onDidChange.on(() => {
      changes += 1;
    });
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(room.roomDoc));
    remote.getMap(ROOM_MAPS.locks).delete('lock1');
    Y.applyUpdate(room.roomDoc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(room.roomDoc)));
    expect([...readLocks(room.roomDoc).keys()]).toEqual(['lock1', 'lock2']);

    room.fake.participants.delete('ama');
    room.fake.onParticipantLeft.emit('ama');
    expect([...room.locks.locks().keys()]).toEqual(['lock2']);

    room.setNow(1_000 + 60_000);
    vi.advanceTimersByTime(60_001);
    expect(room.locks.locks().size).toBe(0);
    expect(readLocks(room.roomDoc).size).toBe(0);
    expect(changes).toBeGreaterThan(0);
    room.locks.dispose();
    room.locks.dispose();
  });
});

describe('GuestLocks', () => {
  it('asks the host and resolves with its answer', async () => {
    const roomDoc = new Y.Doc();
    const { client, onMessage, sent } = fakeClient({ host: 'host', ama: 'editor' });
    const locks = new GuestLocks(
      {
        roomId: 'room',
        roomDoc,
        client,
        userId: 'ama',
        displayName: 'Ama',
        textOf: () => null,
        newId: counter(),
      },
      'host',
    );
    expect(locks.role).toBe('editor');
    expect(locks.userId).toBe('ama');
    const answered = locks.request({ kind: 'release', lockId: 'lockX' });
    expect(sent[0]?.type).toBe('lock-op');
    expect(sent[0]?.to).toBe('host');
    onMessage.emit(
      guestMessage(
        'kofi',
        'lock-result',
        encodeFilePayload('lock-result', { requestId: 'lock1', ok: true, lockId: 'lockX' }),
      ),
    );
    onMessage.emit(
      guestMessage(
        'host',
        'lock-result',
        encodeFilePayload('lock-result', { requestId: 'lock1', ok: false, error: 'not_found' }),
      ),
    );
    expect(await answered).toEqual({ ok: false, error: 'not_found' });
    onMessage.emit(
      guestMessage(
        'host',
        'lock-result',
        encodeFilePayload('lock-result', { requestId: 'other', ok: true, lockId: 'lockX' }),
      ),
    );
    locks.dispose();
  });

  it('gives up when the host does not answer or the session ends', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient({ host: 'host', ama: 'editor' });
    const options = {
      roomId: 'room',
      roomDoc: new Y.Doc(),
      client,
      userId: 'ama',
      displayName: 'Ama',
      textOf: () => null,
      newId: counter(),
    };
    const slow = new GuestLocks(options, 'host', 100);
    const timedOut = slow.request({ kind: 'release', lockId: 'lockX' });
    vi.advanceTimersByTime(101);
    await expect(timedOut).rejects.toThrow('The host did not answer');
    const ended = new GuestLocks({ ...options, roomDoc: new Y.Doc() }, 'host');
    const pending = ended.request({ kind: 'release', lockId: 'lockX' });
    ended.dispose();
    await expect(pending).rejects.toThrow('The session ended');
  });

  it('reports which lock an edit would touch, skipping the user’s own', () => {
    const roomDoc = new Y.Doc();
    const fileDoc = new Y.Doc();
    const text = fileDoc.getText('content');
    text.insert(0, SOURCE);
    const { client } = fakeClient({ host: 'host', ama: 'editor' });
    const locks = new GuestLocks(
      { roomId: 'room', roomDoc, client, userId: 'ama', displayName: 'Ama', textOf: () => text },
      'host',
    );
    const lock = (userId: string, range: { from: number; to: number }) => ({
      userId,
      name: userId,
      fileId: 'f1',
      ...lockPositions(text, range),
      createdAt: 0,
      expiresAt: Date.now() + 60_000,
    });
    roomDoc.getMap(ROOM_MAPS.locks).set('l1', lock('kofi', FUNCTION_B));
    roomDoc.getMap(ROOM_MAPS.locks).set('l2', lock('ama', { from: 0, to: 10 }));
    expect(locks.lockAt('f1', { offset: FUNCTION_B.from + 3, deleteLength: 0 })?.userId).toBe(
      'kofi',
    );
    expect(locks.lockAt('f1', { offset: 3, deleteLength: 0 })).toBeNull();
    expect(locks.lockAt('f2', { offset: FUNCTION_B.from + 3, deleteLength: 0 })).toBeNull();
    text.insert(FUNCTION_B.from, 'x');
    expect(locks.rangeOf(lock('kofi', FUNCTION_B))).not.toBeNull();
    locks.dispose();
  });
});

describe('lock text', () => {
  it('describes errors, durations and spans', () => {
    expect(lockErrorText('overlaps')).toBe('Some of these lines are already locked.');
    for (const error of ['not_found', 'forbidden', 'too_many', 'invalid_range'] as const) {
      expect(lockErrorText(error).length).toBeGreaterThan(10);
    }
    expect(durationLabel(15)).toBe('15 minutes');
    expect(durationLabel(60)).toBe('1 hour');
    expect(durationLabel(120)).toBe('2 hours');
    expect(lineSpan(2, 2)).toBe('line 3');
    expect(lineSpan(2, 9)).toBe('lines 3–10');
    expect(lockLabel('Ama', '14:30')).toBe('Locked by Ama until 14:30');
  });
});
