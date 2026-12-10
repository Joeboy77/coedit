import { initCrypto, type Role } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  decodeFilePayload,
  DEBUG_BACKLOG_CHARS,
  Emitter,
  encodeFilePayload,
  GuestDebugRoom,
  HostDebugRoom,
  maskDebugState,
  MAX_BREAKPOINTS,
  MAX_DEBUGGERS,
  MAX_DEBUG_VALUE,
  readBreakpoints,
  readDebuggers,
  readDebugState,
  ROOM_MAPS,
  SecretMasker,
  splitText,
  stoppedFrame,
  type DebugClient,
  type DebugHandler,
  type DebugOperation,
  type DebugState,
  type ReceivedMessage,
} from '../src/index.js';

interface Sent {
  readonly type: string;
  readonly payload: Uint8Array;
  readonly to: string | undefined;
}

function fakeClient(roles: Record<string, Role>) {
  const onMessage = new Emitter<ReceivedMessage>();
  const onParticipantJoined = new Emitter<string>();
  const sent: Sent[] = [];
  const client: DebugClient = {
    onMessage,
    onParticipantJoined,
    send: (type, _docId, payload, to) => {
      sent.push({ type, payload, to });
    },
    roleOf: (userId) => roles[userId] ?? null,
  };
  return { client, onMessage, onParticipantJoined, sent };
}

function message(from: string, type: ReceivedMessage['type'], payload: Uint8Array) {
  return { type, docId: 'room', from, payload, directed: true } as ReceivedMessage;
}

function stopped(overrides: Partial<DebugState> = {}): DebugState {
  return {
    sessionId: 'debug1',
    name: 'Launch Program',
    type: 'node',
    status: 'stopped',
    reason: 'breakpoint',
    frames: [{ name: 'main', fileId: 'file1', line: 3, column: 1 }],
    scopes: [
      { name: 'Local', variables: [{ name: 'total', value: '42', type: 'number' }], more: false },
    ],
    hidden: false,
    startedAt: 1,
    ...overrides,
  };
}

function recordingHandler() {
  const calls: string[] = [];
  const handler: DebugHandler = {
    step: (operation) => {
      calls.push(`step ${operation.action}`);
      return Promise.resolve(null);
    },
    addBreakpoint: (fileId, line) => {
      calls.push(`add ${fileId}:${String(line)}`);
      return Promise.resolve(null);
    },
    removeBreakpoint: (fileId, line) => {
      calls.push(`remove ${fileId}:${String(line)}`);
      return Promise.resolve(null);
    },
  };
  return { calls, handler };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setup() {
  const roomDoc = new Y.Doc();
  const fake = fakeClient({ host: 'host', ama: 'editor', kofi: 'editor', yaw: 'viewer' });
  const host = new HostDebugRoom({
    roomId: 'room',
    roomDoc,
    client: fake.client,
    userId: 'host',
    hostUserId: 'host',
  });
  const { calls, handler } = recordingHandler();
  host.setHandler(handler);
  const results = (): unknown[] =>
    fake.sent
      .filter((item) => item.type === 'debug-result')
      .map((item) => decodeFilePayload('debug-result', item.payload));
  const ask = async (from: string, operation: DebugOperation, requestId = 'r1') => {
    fake.onMessage.emit(
      message(from, 'debug-op', encodeFilePayload('debug-op', { requestId, operation })),
    );
    await settle();
  };
  return { roomDoc, fake, host, calls, results, ask };
}

beforeAll(async () => {
  await initCrypto();
});

describe('debug room', () => {
  it('publishes state, breakpoints and who may debug to the room', () => {
    const { roomDoc, host } = setup();
    host.publish(stopped());
    host.setBreakpoints([{ fileId: 'file1', line: 3, enabled: true, conditional: false }]);
    host.grant('ama');
    expect(readDebugState(roomDoc)?.frames[0]?.line).toBe(3);
    expect(readBreakpoints(roomDoc)).toHaveLength(1);
    expect([...readDebuggers(roomDoc)]).toEqual(['ama']);
    host.publish(null);
    expect(readDebugState(roomDoc)).toBeNull();
    expect(stoppedFrame(stopped())?.fileId).toBe('file1');
    expect(stoppedFrame(stopped({ status: 'running' }))).toBeNull();
  });

  it('lets only people the host allows step and change breakpoints', async () => {
    const { host, calls, results, ask } = setup();
    host.publish(stopped());
    await ask('ama', { kind: 'step', sessionId: 'debug1', action: 'next' });
    expect(calls).toEqual([]);
    expect(results()).toEqual([{ requestId: 'r1', ok: false, error: 'forbidden' }]);
    host.grant('ama');
    await ask('ama', { kind: 'step', sessionId: 'debug1', action: 'next' }, 'r2');
    await ask('ama', { kind: 'add-breakpoint', fileId: 'file1', line: 9 }, 'r3');
    await ask('kofi', { kind: 'add-breakpoint', fileId: 'file1', line: 10 }, 'r4');
    await ask('stranger', { kind: 'step', sessionId: 'debug1', action: 'continue' }, 'r5');
    expect(calls).toEqual(['step next', 'add file1:9']);
    expect(results().slice(1)).toEqual([
      { requestId: 'r2', ok: true },
      { requestId: 'r3', ok: true },
      { requestId: 'r4', ok: false, error: 'forbidden' },
      { requestId: 'r5', ok: false, error: 'forbidden' },
    ]);
    host.revoke('ama');
    await ask('ama', { kind: 'step', sessionId: 'debug1', action: 'next' }, 'r6');
    expect(calls).toHaveLength(2);
  });

  it('checks the session and whether it is paused before stepping', async () => {
    const { host, calls, results, ask } = setup();
    host.grant('ama');
    await ask('ama', { kind: 'step', sessionId: 'debug1', action: 'next' });
    host.publish(stopped());
    await ask('ama', { kind: 'step', sessionId: 'other', action: 'next' }, 'r2');
    await ask('ama', { kind: 'step', sessionId: 'debug1', action: 'pause' }, 'r3');
    host.publish(stopped({ status: 'running', reason: null }));
    await ask('ama', { kind: 'step', sessionId: 'debug1', action: 'stepIn' }, 'r4');
    await ask('ama', { kind: 'step', sessionId: 'debug1', action: 'pause' }, 'r5');
    expect(calls).toEqual(['step pause']);
    expect(results()).toEqual([
      { requestId: 'r1', ok: false, error: 'no_session' },
      { requestId: 'r2', ok: false, error: 'no_session' },
      { requestId: 'r3', ok: false, error: 'not_stopped' },
      { requestId: 'r4', ok: false, error: 'not_stopped' },
      { requestId: 'r5', ok: true },
    ]);
  });

  it('ignores breakpoint changes that change nothing and limits how many there are', async () => {
    const { host, calls, results, ask } = setup();
    host.grant('ama');
    host.setBreakpoints([{ fileId: 'file1', line: 3, enabled: true, conditional: false }]);
    await ask('ama', { kind: 'add-breakpoint', fileId: 'file1', line: 3 });
    await ask('ama', { kind: 'remove-breakpoint', fileId: 'file1', line: 4 }, 'r2');
    await ask('ama', { kind: 'remove-breakpoint', fileId: 'file1', line: 3 }, 'r3');
    expect(calls).toEqual(['remove file1:3']);
    host.setBreakpoints(
      Array.from({ length: MAX_BREAKPOINTS }, (_, index) => ({
        fileId: 'file1',
        line: index + 1,
        enabled: true,
        conditional: false,
      })),
    );
    await ask('ama', { kind: 'add-breakpoint', fileId: 'file2', line: 1 }, 'r4');
    expect(results().at(-1)).toEqual({ requestId: 'r4', ok: false, error: 'too_many' });
  });

  it('answers no_session when nothing is being debugged on the host', async () => {
    const { host, results, ask } = setup();
    host.setHandler(null);
    host.grant('ama');
    await ask('ama', { kind: 'add-breakpoint', fileId: 'file1', line: 1 });
    expect(results()).toEqual([{ requestId: 'r1', ok: false, error: 'no_session' }]);
  });

  it('puts back the room map when a guest changes it', () => {
    const { roomDoc, host } = setup();
    host.publish(stopped());
    host.grant('ama');
    const guestDoc = new Y.Doc();
    Y.applyUpdate(guestDoc, Y.encodeStateAsUpdate(roomDoc));
    guestDoc.getMap(ROOM_MAPS.debug).set('debuggers', ['ama', 'kofi']);
    guestDoc.getMap(ROOM_MAPS.debug).delete('state');
    Y.applyUpdate(roomDoc, Y.encodeStateAsUpdate(guestDoc));
    expect([...readDebuggers(roomDoc)]).toEqual(['ama']);
    expect(readDebugState(roomDoc)?.sessionId).toBe('debug1');
  });

  it('masks secrets and clips long values', () => {
    const masker = new SecretMasker([{ name: 'API_KEY', value: 'sk_live_debug_value_1' }]);
    const masked = maskDebugState(
      stopped({
        scopes: [
          {
            name: 'Local',
            variables: [
              { name: 'key', value: "'sk_live_debug_value_1'", type: 'string' },
              { name: 'long', value: 'x'.repeat(MAX_DEBUG_VALUE + 50), type: 'string' },
            ],
            more: false,
          },
        ],
      }),
      (text) => masker.mask(text),
    );
    const values = masked.scopes[0]?.variables.map((variable) => variable.value) ?? [];
    expect(values[0]).not.toContain('sk_live_debug_value_1');
    expect(values[1]).toHaveLength(MAX_DEBUG_VALUE);
  });

  it('streams console output to guests, with a backlog for late joiners', () => {
    const { roomDoc, fake, host } = setup();
    host.output('ignored before a session\n');
    host.publish(stopped());
    host.output('first\n');
    host.output('second\n');
    const guestDoc = new Y.Doc();
    Y.applyUpdate(guestDoc, Y.encodeStateAsUpdate(roomDoc));
    const guestFake = fakeClient({ host: 'host' });
    const guest = new GuestDebugRoom({
      roomId: 'room',
      roomDoc: guestDoc,
      client: guestFake.client,
      userId: 'ama',
      hostUserId: 'host',
    });
    fake.sent.length = 0;
    fake.onParticipantJoined.emit('ama');
    for (const item of fake.sent) {
      guestFake.onMessage.emit(message('host', 'debug-output', item.payload));
    }
    for (const item of fake.sent) {
      guestFake.onMessage.emit(message('host', 'debug-output', item.payload));
    }
    guestFake.onMessage.emit(
      message('kofi', 'debug-output', fake.sent[0]?.payload ?? new Uint8Array()),
    );
    expect(fake.sent.every((item) => item.to === 'ama')).toBe(true);
    expect(guest.backlog()).toBe('first\nsecond\n');
    host.publish(stopped({ sessionId: 'debug2' }));
    expect(host.backlog()).toBe('');
    guest.dispose();
  });

  it('keeps the backlog bounded and splits large output', () => {
    const { host } = setup();
    host.publish(stopped());
    host.output('y'.repeat(DEBUG_BACKLOG_CHARS * 2));
    expect(host.backlog().length).toBeLessThanOrEqual(DEBUG_BACKLOG_CHARS);
    expect(splitText('ab\u{1F600}', 3)).toEqual(['ab', '\u{1F600}']);
  });

  it('sends guest requests to the host and resolves with its answer', async () => {
    const { roomDoc, fake, host, calls } = setup();
    host.grant('ama');
    host.publish(stopped());
    const guestDoc = new Y.Doc();
    Y.applyUpdate(guestDoc, Y.encodeStateAsUpdate(roomDoc));
    const guestFake = fakeClient({ host: 'host' });
    const guest = new GuestDebugRoom({
      roomId: 'room',
      roomDoc: guestDoc,
      client: guestFake.client,
      userId: 'ama',
      hostUserId: 'host',
      newId: () => 'req1',
    });
    expect(guest.canDebug()).toBe(true);
    expect(guest.state()?.status).toBe('stopped');
    const answer = guest.request({ kind: 'step', sessionId: 'debug1', action: 'stepOut' });
    const request = guestFake.sent[0];
    expect(request?.to).toBe('host');
    fake.onMessage.emit(message('ama', 'debug-op', request?.payload ?? new Uint8Array()));
    await settle();
    const reply = fake.sent.find((item) => item.type === 'debug-result');
    guestFake.onMessage.emit(message('host', 'debug-result', reply?.payload ?? new Uint8Array()));
    await expect(answer).resolves.toEqual({ ok: true });
    expect(calls).toEqual(['step stepOut']);
    const late = guest.request({ kind: 'add-breakpoint', fileId: 'file1', line: 2 });
    guest.dispose();
    await expect(late).rejects.toThrow('The session ended');
  });

  it('gives up when the host does not answer', async () => {
    const guestFake = fakeClient({ host: 'host' });
    const guest = new GuestDebugRoom({
      roomId: 'room',
      roomDoc: new Y.Doc(),
      client: guestFake.client,
      userId: 'ama',
      hostUserId: 'host',
      newId: () => 'req9',
      timeoutMs: 5,
    });
    expect(guest.canDebug()).toBe(false);
    await expect(
      guest.request({ kind: 'add-breakpoint', fileId: 'file1', line: 2 }),
    ).rejects.toThrow('did not answer');
    guest.dispose();
  });

  it('handles odd messages, limits and a closed room quietly', async () => {
    const { roomDoc, fake, host, calls, results, ask } = setup();
    expect([host.userId, host.hostUserId]).toEqual(['host', 'host']);
    expect(host.state()).toBeNull();
    host.grant('host');
    host.grant('ama');
    host.grant('ama');
    expect([...host.debuggers()]).toEqual(['ama']);
    host.revoke('nobody');
    for (let index = host.debuggers().size; index < MAX_DEBUGGERS; index += 1) {
      host.grant(`user${String(index)}`);
    }
    expect(() => {
      host.grant('one-too-many');
    }).toThrow('Too many');
    host.publish(stopped());
    await expect(
      host.request({ kind: 'step', sessionId: 'debug1', action: 'continue' }),
    ).resolves.toEqual({ ok: true });
    fake.onMessage.emit(message('ama', 'terminal-input', new Uint8Array([1])));
    fake.onMessage.emit(message('ama', 'debug-op', new TextEncoder().encode('{"bad":1}')));
    fake.onMessage.emit({
      ...message(
        'ama',
        'debug-op',
        encodeFilePayload('debug-op', {
          requestId: 'other',
          operation: { kind: 'add-breakpoint', fileId: 'file1', line: 1 },
        }),
      ),
      docId: 'another-room',
    });
    await settle();
    expect(calls).toEqual(['step continue']);
    host.setHandler({
      step: () => Promise.reject(new Error('adapter gone')),
      addBreakpoint: () => Promise.resolve('not_shared'),
      removeBreakpoint: () => Promise.resolve(null),
    });
    await ask('ama', { kind: 'step', sessionId: 'debug1', action: 'next' }, 'r7');
    await ask('ama', { kind: 'add-breakpoint', fileId: 'file9', line: 1 }, 'r8');
    expect(results().slice(-2)).toEqual([
      { requestId: 'r7', ok: false, error: 'failed' },
      { requestId: 'r8', ok: false, error: 'not_shared' },
    ]);
    host.publish(null);
    fake.onParticipantJoined.emit('ama');
    const before = fake.sent.length;
    void ask('ama', { kind: 'add-breakpoint', fileId: 'file1', line: 1 }, 'r9');
    host.dispose();
    host.dispose();
    await settle();
    expect(fake.sent.length).toBe(before);
    host.publish(stopped());
    host.setBreakpoints([{ fileId: 'file1', line: 1, enabled: true, conditional: false }]);
    host.output('late');
    expect(readDebugState(roomDoc)).toBeNull();
    expect(readBreakpoints(roomDoc)).toEqual([]);
  });

  it('lets a guest follow a new session and ignore what it should not trust', async () => {
    const { roomDoc, host } = setup();
    host.publish(stopped());
    host.setBreakpoints([{ fileId: 'file1', line: 4, enabled: false, conditional: true }]);
    const guestDoc = new Y.Doc();
    const sync = (): void => {
      Y.applyUpdate(guestDoc, Y.encodeStateAsUpdate(roomDoc));
    };
    sync();
    const guestFake = fakeClient({ host: 'host' });
    const guest = new GuestDebugRoom({
      roomId: 'room',
      roomDoc: guestDoc,
      client: guestFake.client,
      userId: 'ama',
      hostUserId: 'host',
    });
    let changes = 0;
    guest.onDidChange.on(() => {
      changes += 1;
    });
    expect([guest.userId, guest.hostUserId]).toEqual(['ama', 'host']);
    expect(guest.breakpoints()).toEqual([
      { fileId: 'file1', line: 4, enabled: false, conditional: true },
    ]);
    const output = (sessionId: string, seq: number, chunk: string) =>
      message('host', 'debug-output', encodeFilePayload('debug-output', { sessionId, seq, chunk }));
    guestFake.onMessage.emit(output('debug1', 1, 'one\n'));
    guestFake.onMessage.emit({ ...output('debug1', 2, 'spoofed\n'), from: 'kofi' });
    guestFake.onMessage.emit(message('host', 'debug-output', new TextEncoder().encode('[]')));
    guestFake.onMessage.emit(message('host', 'debug-result', new TextEncoder().encode('[]')));
    guestFake.onMessage.emit(
      message(
        'host',
        'debug-result',
        encodeFilePayload('debug-result', { requestId: 'nope', ok: true }),
      ),
    );
    guestFake.onMessage.emit(message('host', 'terminal-output', new Uint8Array([1])));
    expect(guest.backlog()).toBe('one\n');
    host.publish(stopped({ sessionId: 'debug2', status: 'running' }));
    sync();
    expect(changes).toBeGreaterThan(0);
    expect(guest.backlog()).toBe('');
    guestFake.onMessage.emit(output('debug3', 1, 'three\n'));
    expect(guest.backlog()).toBe('three\n');
    const pending = guest.request({ kind: 'add-breakpoint', fileId: 'file1', line: 1 });
    const sent = guestFake.sent.at(-1);
    const request = decodeFilePayload('debug-op', sent?.payload ?? new Uint8Array());
    guestFake.onMessage.emit(
      message(
        'host',
        'debug-result',
        encodeFilePayload('debug-result', {
          requestId: request?.requestId ?? '',
          ok: false,
          error: 'too_many',
        }),
      ),
    );
    await expect(pending).resolves.toEqual({ ok: false, error: 'too_many' });
    guest.dispose();
    guest.dispose();
    sync();
  });
});
