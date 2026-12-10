import { initCrypto, type Role } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  addCopyNote,
  clockText,
  copyText,
  elapsedMs,
  Emitter,
  encodeFilePayload,
  GuestClassroom,
  HostClassroom,
  MAX_COPY_CHARS,
  MAX_COPY_NOTES,
  readClassroom,
  readCopyNotes,
  readInterview,
  remainingMs,
  ROOM_MAPS,
  toBase64,
  type ClassroomClient,
  type ReceivedMessage,
} from '../src/index.js';

beforeAll(async () => {
  await initCrypto();
});

interface Delivery {
  readonly type: string;
  readonly from: string;
  readonly to: string | undefined;
}

function network(roles: Record<string, Role>) {
  const inboxes = new Map<string, Emitter<ReceivedMessage>>();
  const log: Delivery[] = [];
  let paused = false;
  const queue: (() => void)[] = [];
  const clientFor = (userId: string): ClassroomClient => {
    const onMessage = new Emitter<ReceivedMessage>();
    inboxes.set(userId, onMessage);
    return {
      onMessage,
      send: (type, docId, payload, to) => {
        log.push({ type, from: userId, to });
        const deliver = (): void => {
          for (const [target, inbox] of inboxes) {
            if (target !== userId && (to === undefined || to === target)) {
              inbox.emit({ type, docId, from: userId, payload, directed: to !== undefined });
            }
          }
        };
        if (paused) {
          queue.push(deliver);
        } else {
          deliver();
        }
      },
      roleOf: (id) => roles[id] ?? null,
      profileOf: (id) => (id in roles ? { name: `Name ${id}`, github: null } : null),
    };
  };
  return {
    clientFor,
    log,
    inject: (to: string, message: ReceivedMessage) => {
      inboxes.get(to)?.emit(message);
    },
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
      for (const deliver of queue.splice(0)) {
        deliver();
      }
    },
  };
}

function counter(prefix: string): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `${prefix}${String(next)}`;
  };
}

function setup() {
  const net = network({ teacher: 'host', ama: 'viewer', kofi: 'viewer', esi: 'editor' });
  const roomDoc = new Y.Doc();
  let clock = 1_000;
  const host = new HostClassroom({
    roomId: 'room',
    roomDoc,
    client: net.clientFor('teacher'),
    userId: 'teacher',
    hostUserId: 'teacher',
    displayName: 'Teacher',
    newId: counter('id'),
    now: () => clock,
  });
  const guestDocs = new Map<string, Y.Doc>();
  const sync = (): void => {
    for (const doc of guestDocs.values()) {
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(roomDoc));
    }
  };
  const student = (userId: string) => {
    const doc = new Y.Doc();
    guestDocs.set(userId, doc);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(roomDoc));
    return new GuestClassroom(
      {
        roomId: 'room',
        roomDoc: doc,
        client: net.clientFor(userId),
        userId,
        hostUserId: 'teacher',
        newId: counter(`${userId}-`),
        now: () => clock,
      },
      `Name ${userId}`,
    );
  };
  return {
    net,
    roomDoc,
    host,
    student,
    sync,
    guestDoc: (userId: string) => guestDocs.get(userId),
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe('classroom', () => {
  it('collects raised hands from students and keeps the room state host-written', () => {
    const { host, student, sync, roomDoc, net, tick, guestDoc } = setup();
    const ama = student('ama');
    const kofi = student('kofi');
    ama.raiseHand(true);
    expect(host.raisedHands()).toEqual([]);
    expect(host.start()).toEqual({ hands: {}, exercise: null });
    ama.raiseHand(true);
    tick(5);
    kofi.raiseHand(true);
    ama.raiseHand(true);
    sync();
    expect(host.raisedHands()).toEqual([
      ['ama', 1_000],
      ['kofi', 1_005],
    ]);
    expect(ama.handRaised()).toBe(true);
    expect(kofi.raisedHands().map(([id]) => id)).toEqual(['ama', 'kofi']);
    kofi.raiseHand(false);
    host.lowerHand('ama');
    host.lowerHand('nobody');
    sync();
    expect(ama.handRaised()).toBe(false);
    expect(host.raisedHands()).toEqual([]);
    net.inject('teacher', {
      type: 'hand',
      docId: 'room',
      from: 'stranger',
      payload: encodeFilePayload('hand', { raised: true }),
      directed: true,
    });
    net.inject('teacher', {
      type: 'hand',
      docId: 'room',
      from: 'teacher',
      payload: encodeFilePayload('hand', { raised: true }),
      directed: true,
    });
    net.inject('teacher', {
      type: 'hand',
      docId: 'room',
      from: 'ama',
      payload: new TextEncoder().encode('{}'),
      directed: true,
    });
    expect(host.raisedHands()).toEqual([]);
    expect(
      net.log.filter((item) => item.type === 'hand').every((item) => item.to === 'teacher'),
    ).toBe(true);
    const tampered = guestDoc('ama');
    tampered?.getMap(ROOM_MAPS.classroom).set('state', { hands: { ama: 1 }, exercise: null });
    if (tampered !== undefined) {
      Y.applyUpdate(roomDoc, Y.encodeStateAsUpdate(tampered));
    }
    expect(readClassroom(roomDoc)?.hands).toEqual({});
    host.stop();
    expect(readClassroom(roomDoc)).toBeNull();
    host.dispose();
    host.dispose();
    ama.dispose();
    kofi.dispose();
  });

  it('gives each student a private copy only they and the teacher receive, and collects them', () => {
    const { host, student, sync, net } = setup();
    const ama = student('ama');
    const kofi = student('kofi');
    expect(() => host.startExercise('Loops', [{ path: 'a.py', content: 'x' }], ['ama'])).toThrow(
      'classroom mode',
    );
    host.start();
    expect(() => host.startExercise('Loops', [], ['ama'])).toThrow('Choose between');
    const exercise = host.startExercise(
      'Loops',
      [
        { path: 'loops.py', content: 'for i in range(3):\n    pass\n' },
        { path: 'notes.md', content: '# Notes\n' },
      ],
      ['ama', 'kofi', 'teacher'],
    );
    expect(exercise.paths).toEqual(['loops.py', 'notes.md']);
    expect(host.students().sort()).toEqual(['ama', 'kofi']);
    sync();
    expect([...ama.myCopies().keys()]).toEqual(['loops.py', 'notes.md']);
    const amaCopy = ama.copyDoc('loops.py');
    expect(amaCopy === null ? '' : copyText(amaCopy).toJSON()).toBe(
      'for i in range(3):\n    pass\n',
    );
    const amaText = amaCopy === null ? null : copyText(amaCopy);
    amaText?.insert(amaText.length, 'print("ama")\n');
    const kofiCopy = kofi.copyDoc('loops.py');
    const kofiText = kofiCopy === null ? null : copyText(kofiCopy);
    kofiText?.insert(0, '# kofi\n');
    const hostAma = host.copyDoc('ama', 'loops.py');
    const hostKofi = host.copyDoc('kofi', 'loops.py');
    expect(hostAma === null ? '' : copyText(hostAma).toJSON()).toContain('print("ama")');
    expect(hostKofi === null ? '' : copyText(hostKofi).toJSON()).toMatch(/^# kofi/);
    expect(kofiText?.toJSON()).not.toContain('ama');
    const copyTraffic = net.log.filter((item) => item.type.startsWith('copy-'));
    expect(copyTraffic.length).toBeGreaterThan(0);
    expect(copyTraffic.every((item) => item.to !== undefined)).toBe(true);
    expect(
      copyTraffic.every(
        (item) =>
          (item.from === 'teacher' && item.to !== 'teacher') ||
          (item.from !== 'teacher' && item.to === 'teacher'),
      ),
    ).toBe(true);
    expect(
      copyTraffic.some(
        (item) =>
          (item.from === 'ama' && item.to === 'kofi') ||
          (item.from === 'kofi' && item.to === 'ama'),
      ),
    ).toBe(false);

    const copyId = host.copyIdOf('ama', 'loops.py') ?? '';
    expect(host.addNote(copyId, 2, 'Try printing i here.')).toBe(true);
    expect(ama.notes(ama.copyIdOf('loops.py') ?? '')).toMatchObject([
      { line: 2, body: 'Try printing i here.', name: 'Teacher', authorId: 'teacher' },
    ]);
    expect(ama.addNote(ama.copyIdOf('loops.py') ?? '', 2, 'Done!')).toBe(true);
    expect(host.notes(copyId).map((note) => note.body)).toEqual(['Try printing i here.', 'Done!']);
    expect(kofi.notes(kofi.copyIdOf('loops.py') ?? '')).toEqual([]);
    expect(host.addNote('missing', 1, 'x')).toBe(false);
    expect(host.notes('missing')).toEqual([]);

    expect(host.assign('esi')).toBe(true);
    expect(host.assign('esi')).toBe(false);
    expect(host.assign('teacher')).toBe(false);
    const esi = student('esi');
    sync();
    expect(
      esi.copyDoc('notes.md') === null
        ? ''
        : copyText(esi.copyDoc('notes.md') ?? new Y.Doc()).toJSON(),
    ).toBe('# Notes\n');

    const collected = host.collect();
    expect([...collected.keys()].sort()).toEqual(['ama', 'esi', 'kofi']);
    expect(collected.get('ama')?.get('loops.py')).toContain('print("ama")');
    expect(collected.get('kofi')?.get('notes.md')).toBe('# Notes\n');
    sync();
    expect(ama.exercise()?.collectedAt).not.toBeNull();
    host.endExercise();
    sync();
    expect(ama.myCopies().size).toBe(0);
    expect(ama.copyDoc('loops.py')).toBeNull();
    expect(host.copyDoc('ama', 'loops.py')).toBeNull();
    expect(host.copyIdOf('ama', 'loops.py')).toBeNull();
    expect(host.assign('ama')).toBe(false);
    expect(() => host.collect()).toThrow('no exercise');
    ama.dispose();
    kofi.dispose();
    esi.dispose();
    host.dispose();
  });

  it('catches a copy up after messages were missed, and ignores copy traffic from anyone else', () => {
    const { host, student, sync, net } = setup();
    host.start();
    host.startExercise('Late', [{ path: 'a.txt', content: 'start' }], ['ama']);
    sync();
    const ama = student('ama');
    const doc = ama.copyDoc('a.txt');
    expect(doc === null ? '' : copyText(doc).toJSON()).toBe('start');
    net.pause();
    const hostDoc = host.copyDoc('ama', 'a.txt');
    if (hostDoc !== null) {
      copyText(hostDoc).insert(5, ' from teacher');
    }
    if (doc !== null) {
      copyText(doc).insert(0, 'ama: ');
    }
    net.resume();
    ama.resync();
    expect(doc === null ? '' : copyText(doc).toJSON()).toBe('ama: start from teacher');
    expect(hostDoc === null ? '' : copyText(hostDoc).toJSON()).toBe('ama: start from teacher');

    const copyId = ama.copyIdOf('a.txt') ?? '';
    const sneaky = new Y.Doc();
    copyText(sneaky).insert(0, 'stolen');
    net.inject('teacher', {
      type: 'copy-update',
      docId: 'room',
      from: 'kofi',
      payload: encodeFilePayload('copy-update', {
        copyId,
        update: toBase64(Y.encodeStateAsUpdate(sneaky)),
      }),
      directed: true,
    });
    net.inject('teacher', {
      type: 'copy-update',
      docId: 'room',
      from: 'ama',
      payload: encodeFilePayload('copy-update', {
        copyId,
        update: toBase64(new Uint8Array([1, 2, 3])),
      }),
      directed: true,
    });
    net.inject('teacher', {
      type: 'copy-sync',
      docId: 'room',
      from: 'ama',
      payload: encodeFilePayload('copy-sync', {
        copyId,
        stateVector: toBase64(new Uint8Array([9, 9, 9])),
        answer: true,
      }),
      directed: true,
    });
    net.inject('teacher', {
      type: 'copy-sync',
      docId: 'room',
      from: 'kofi',
      payload: encodeFilePayload('copy-sync', {
        copyId,
        stateVector: toBase64(Y.encodeStateVector(new Y.Doc())),
        answer: true,
      }),
      directed: true,
    });
    net.inject('teacher', {
      type: 'sync-step1',
      docId: 'room',
      from: 'ama',
      payload: new Uint8Array(),
      directed: false,
    });
    expect(hostDoc === null ? '' : copyText(hostDoc).toJSON()).toBe('ama: start from teacher');
    const huge = new Y.Doc();
    Y.applyUpdate(huge, Y.encodeStateAsUpdate(hostDoc ?? new Y.Doc()));
    copyText(huge).insert(0, 'z'.repeat(MAX_COPY_CHARS));
    net.inject('teacher', {
      type: 'copy-update',
      docId: 'room',
      from: 'ama',
      payload: encodeFilePayload('copy-update', {
        copyId,
        update: toBase64(Y.encodeStateAsUpdate(huge, Y.encodeStateVector(hostDoc ?? new Y.Doc()))),
      }),
      directed: true,
    });
    expect(hostDoc === null ? 0 : copyText(hostDoc).length).toBe(MAX_COPY_CHARS);
    ama.dispose();
    host.dispose();
  });

  it('runs an interview timer everyone can read', () => {
    const { host, student, sync, tick, roomDoc } = setup();
    expect(host.endInterview()).toBeNull();
    const started = host.startInterview(30 * 60_000);
    const esi = student('esi');
    sync();
    expect(esi.interview()).toEqual(started);
    tick(10 * 60_000);
    const state = readInterview(roomDoc);
    expect(state === null ? null : remainingMs(state, 1_000 + 10 * 60_000)).toBe(20 * 60_000);
    const ended = host.endInterview();
    expect(ended?.endedAt).toBe(1_000 + 10 * 60_000);
    expect(host.endInterview()?.endedAt).toBe(ended?.endedAt);
    expect(ended === null ? 0 : elapsedMs(ended, 99_999_999)).toBe(10 * 60_000);
    expect(remainingMs({ startedAt: 0, durationMs: null, endedAt: null }, 5)).toBeNull();
    expect(elapsedMs({ startedAt: 10, durationMs: null, endedAt: null }, 5)).toBe(0);
    host.clearInterview();
    sync();
    expect(esi.interview()).toBeNull();
    expect(clockText(65_000)).toBe('01:05');
    expect(clockText(3_725_000)).toBe('1:02:05');
    expect(clockText(-61_000)).toBe('-01:01');
    esi.dispose();
    host.dispose();
  });

  it('bounds notes on a copy and ignores invalid ones', () => {
    const doc = new Y.Doc();
    const note = (index: number) => ({
      id: `n${String(index)}`,
      line: 1,
      body: 'hi',
      name: 'T',
      authorId: 'teacher',
      at: index,
    });
    for (let index = 0; index < MAX_COPY_NOTES; index += 1) {
      expect(addCopyNote(doc, note(index))).toBe(true);
    }
    expect(addCopyNote(doc, note(999))).toBe(false);
    const other = new Y.Doc();
    other.getArray('notes').push([{ bad: true }, note(1)]);
    expect(readCopyNotes(other)).toHaveLength(1);
    expect(readCopyNotes(doc)).toHaveLength(MAX_COPY_NOTES);
  });
});
