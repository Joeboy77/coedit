import {
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  maskFor,
  readRunCommands,
  readRunners,
  ROOM_MAPS,
  SecretMasker,
  type ConnectionState,
  type FilePayload,
  type FileMessageType,
  type ReceivedMessage,
} from '@coedit/core';
import { initCrypto, type EncryptedType, type Profile, type Role } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { GuestRunner } from '../../src/run/guestRunner.js';
import { HostRunner, type RunAnswer, type RunRequest } from '../../src/run/hostRunner.js';
import type { RunDefinition } from '../../src/run/runDefinitions.js';
import type { RunOutputEvent, RunStateEvent } from '../../src/run/runService.js';

const ROOM = 'room-1';
const HOST = 'host-1';
const GUEST = 'guest-1';
const node = JSON.stringify(process.execPath);

interface Sent {
  readonly type: EncryptedType;
  readonly payload: Uint8Array;
  readonly to: string | undefined;
}

function fakeClient() {
  const sent: Sent[] = [];
  const roles = new Map<string, Role>([
    [HOST, 'host'],
    [GUEST, 'editor'],
  ]);
  const participants = new Set([HOST, GUEST]);
  return {
    sent,
    roles,
    participants,
    isOpen: true,
    onMessage: new Emitter<ReceivedMessage>(),
    onParticipantJoined: new Emitter<string>(),
    onParticipantLeft: new Emitter<string>(),
    onConnectionChange: new Emitter<ConnectionState>(),
    send: (type: EncryptedType, _docId: string, payload: Uint8Array, to?: string) => {
      sent.push({ type, payload, to });
    },
    roleOf: (userId: string) => roles.get(userId) ?? null,
    profileOf: (userId: string): Profile | null =>
      userId === GUEST ? { name: 'Kofi', github: null } : null,
  };
}

type FakeClient = ReturnType<typeof fakeClient>;

function deliver<T extends FileMessageType>(
  client: FakeClient,
  from: string,
  type: T,
  payload: FilePayload<T>,
): void {
  client.onMessage.emit({
    type,
    docId: ROOM,
    from,
    directed: true,
    payload: encodeFilePayload(type, payload),
  });
}

function sentOf<T extends FileMessageType>(client: FakeClient, type: T): FilePayload<T>[] {
  return client.sent
    .filter((message) => message.type === type)
    .flatMap((message) => {
      const decoded = decodeFilePayload(type, message.payload);
      return decoded === null ? [] : [decoded];
    });
}

async function until(condition: () => boolean): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > 10_000) {
      throw new Error('timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const definitions = new Map<string, RunDefinition>([
  [
    'print',
    {
      label: 'print secret',
      command: `${node} -e "console.log('key=' + process.env.API_KEY)"`,
      cwd: '',
      source: 'setting',
    },
  ],
  [
    'wait',
    {
      label: 'wait',
      command: `${node} -e "setInterval(() => {}, 1000)"`,
      cwd: '',
      source: 'setting',
    },
  ],
]);

function hostRunner(answers: (RunAnswer | null)[] = []) {
  const client = fakeClient();
  const roomDoc = new Y.Doc();
  const asked: RunRequest[] = [];
  const outputs: RunOutputEvent[] = [];
  const states: RunStateEvent[] = [];
  const runner = new HostRunner({
    roomId: ROOM,
    roomDoc,
    client,
    userId: HOST,
    root: '.',
    readDefinitions: () => Promise.resolve(new Map(definitions)),
    readMasker: () =>
      Promise.resolve(new SecretMasker([{ name: 'API_KEY', value: 'sk_live_abcdef123' }])),
    confirm: (request) => {
      asked.push(request);
      return Promise.resolve(answers.shift() ?? null);
    },
    log: { info: () => undefined, warn: () => undefined },
    env: () => ({ ...process.env, API_KEY: 'sk_live_abcdef123' }),
  });
  runner.onOutput.on((event) => outputs.push(event));
  runner.onState.on((event) => states.push(event));
  return { client, roomDoc, runner, asked, outputs, states };
}

beforeAll(async () => {
  await initCrypto();
});

describe('HostRunner', () => {
  it('publishes commands and runners to the room', async () => {
    const { roomDoc, runner } = hostRunner();
    await runner.refresh();
    expect([...readRunCommands(roomDoc).keys()]).toEqual(['print', 'wait']);
    expect(readRunners(roomDoc).size).toBe(0);
    runner.grant(GUEST);
    expect(readRunners(roomDoc).has(GUEST)).toBe(true);
    expect(runner.canRun()).toBe(true);
    runner.dispose();
  });

  it('runs a command for the host and masks secrets in what it shares', async () => {
    const { client, runner, outputs, states } = hostRunner();
    await runner.refresh();
    runner.start('print');
    await until(() => states.some((state) => state.state === 'exited'));
    const shared = sentOf(client, 'run-output')
      .map((output) => output.chunk)
      .join('');
    expect(shared).toBe(`key=${maskFor('API_KEY')}\n`);
    expect(outputs.map((output) => output.chunk).join('')).toBe(shared);
    expect(states.map((state) => [state.state, state.requested])).toEqual([
      ['running', true],
      ['exited', true],
    ]);
    expect(sentOf(client, 'run-output').every((output, index) => output.seq === index + 1)).toBe(
      true,
    );
    runner.dispose();
  });

  it('denies guests without run permission and unknown commands', async () => {
    const { client, runner, asked } = hostRunner(['once']);
    await runner.refresh();
    deliver(client, GUEST, 'run-start', { requestId: 'r1', commandId: 'print' });
    deliver(client, GUEST, 'run-start', { requestId: 'r2', commandId: 'nope' });
    await until(() => sentOf(client, 'run-state').length === 2);
    expect(sentOf(client, 'run-state').map((state) => [state.requestId, state.state])).toEqual([
      ['r1', 'denied'],
      ['r2', 'unavailable'],
    ]);
    expect(client.sent.every((message) => message.to === GUEST)).toBe(true);
    expect(asked).toEqual([]);
    runner.dispose();
  });

  it('asks the host once per guest and command, and Always trusts the guest', async () => {
    const { client, runner, asked } = hostRunner(['once', 'always']);
    await runner.refresh();
    runner.grant(GUEST);
    deliver(client, GUEST, 'run-start', { requestId: 'r1', commandId: 'wait' });
    await until(() => runner.commands().get('wait')?.state === 'running');
    expect(runner.commands().get('wait')?.startedBy).toBe(GUEST);
    deliver(client, GUEST, 'run-start', { requestId: 'r2', commandId: 'wait' });
    await until(() => sentOf(client, 'run-state').some((state) => state.requestId === 'r2'));
    expect(sentOf(client, 'run-state').find((state) => state.requestId === 'r2')?.state).toBe(
      'running',
    );
    deliver(client, GUEST, 'run-stop', { commandId: 'wait' });
    await until(() => runner.commands().get('wait')?.state === 'stopped');
    deliver(client, GUEST, 'run-start', { requestId: 'r3', commandId: 'wait' });
    await until(() => runner.commands().get('wait')?.state === 'running');
    runner.stop('wait');
    await until(() => runner.commands().get('wait')?.state === 'stopped');
    deliver(client, GUEST, 'run-start', { requestId: 'r4', commandId: 'print' });
    await until(() => runner.commands().get('print')?.state === 'exited');
    deliver(client, GUEST, 'run-start', { requestId: 'r5', commandId: 'print' });
    await until(
      () => sentOf(client, 'run-state').filter((s) => s.commandId === 'print').length >= 4,
    );
    expect(asked.map((request) => [request.name, request.label])).toEqual([
      ['Kofi', 'wait'],
      ['Kofi', 'print secret'],
    ]);
    runner.dispose();
  });

  it('shares one prompt between requests and honours a revoke while waiting', async () => {
    const client = fakeClient();
    const asked: RunRequest[] = [];
    let answer: (value: RunAnswer) => void = () => undefined;
    const pending = new Promise<RunAnswer>((resolve) => {
      answer = resolve;
    });
    const waiting = new HostRunner({
      roomId: ROOM,
      roomDoc: new Y.Doc(),
      client,
      userId: HOST,
      root: '.',
      readDefinitions: () => Promise.resolve(new Map(definitions)),
      readMasker: () => Promise.resolve(new SecretMasker([])),
      confirm: (request) => {
        asked.push(request);
        return pending;
      },
      log: { info: () => undefined, warn: () => undefined },
    });
    await waiting.refresh();
    waiting.grant(GUEST);
    deliver(client, GUEST, 'run-start', { requestId: 'r1', commandId: 'wait' });
    deliver(client, GUEST, 'run-start', { requestId: 'r2', commandId: 'wait' });
    await until(() => asked.length === 1);
    waiting.revoke(GUEST);
    answer('once');
    await until(() => sentOf(client, 'run-state').length === 2);
    expect(sentOf(client, 'run-state').map((state) => state.state)).toEqual(['denied', 'denied']);
    expect(asked).toHaveLength(1);
    deliver(client, GUEST, 'run-stop', { commandId: 'wait' });
    waiting.dispose();
  });

  it('puts back run maps a guest changed and reports failures to start', async () => {
    const { client, roomDoc, runner, states } = hostRunner();
    await runner.refresh();
    const forged = new Y.Doc();
    Y.applyUpdate(forged, Y.encodeStateAsUpdate(roomDoc));
    forged.getMap(ROOM_MAPS.runners).set(GUEST, true);
    forged.getMap(ROOM_MAPS.run).set('evil', { label: 'x', command: 'rm -rf /' });
    Y.applyUpdate(roomDoc, Y.encodeStateAsUpdate(forged));
    expect(readRunners(roomDoc).has(GUEST)).toBe(false);
    expect(roomDoc.getMap(ROOM_MAPS.run).has('evil')).toBe(false);

    const broken = new HostRunner({
      roomId: ROOM,
      roomDoc: new Y.Doc(),
      client,
      userId: HOST,
      root: '.',
      readDefinitions: () => Promise.resolve(new Map(definitions)),
      readMasker: () => Promise.reject(new Error('unreadable')),
      confirm: () => Promise.resolve('once'),
      log: { info: () => undefined, warn: () => undefined },
    });
    const brokenStates: RunStateEvent[] = [];
    broken.onState.on((event) => brokenStates.push(event));
    await broken.refresh();
    broken.start('print');
    await until(() => brokenStates.length === 1);
    expect(brokenStates[0]?.state).toBe('failed');

    const throwing = new HostRunner({
      roomId: ROOM,
      roomDoc: new Y.Doc(),
      client,
      userId: HOST,
      root: '.',
      readDefinitions: () => Promise.resolve(new Map(definitions)),
      readMasker: () => Promise.resolve(new SecretMasker([])),
      confirm: () => Promise.resolve('once'),
      log: { info: () => undefined, warn: () => undefined },
      spawn: () => {
        throw new Error('no shell');
      },
    });
    const thrown: RunStateEvent[] = [];
    throwing.onState.on((event) => thrown.push(event));
    await throwing.refresh();
    throwing.start('print');
    await until(() => thrown.length === 1);
    expect(thrown[0]?.state).toBe('failed');
    expect(states).toEqual([]);
    for (const each of [broken, throwing, runner]) {
      each.dispose();
      each.dispose();
    }
    deliver(client, GUEST, 'run-start', { requestId: 'late', commandId: 'print' });
    expect(runner.isAvailable()).toBe(false);
  });
});

describe('GuestRunner', () => {
  function guestRunner() {
    const client = fakeClient();
    const roomDoc = new Y.Doc();
    let next = 0;
    const runner = new GuestRunner({
      roomId: ROOM,
      roomDoc,
      client,
      userId: GUEST,
      hostUserId: HOST,
      newRequestId: () => {
        next += 1;
        return `req-${String(next)}`;
      },
    });
    const outputs: RunOutputEvent[] = [];
    const states: RunStateEvent[] = [];
    runner.onOutput.on((event) => outputs.push(event));
    runner.onState.on((event) => states.push(event));
    return { client, roomDoc, runner, outputs, states };
  }

  it('asks the host to run and stop commands by id only', () => {
    const { client, runner } = guestRunner();
    runner.start('print');
    runner.stop('print');
    expect(client.sent.map((message) => [message.type, message.to])).toEqual([
      ['run-start', HOST],
      ['run-stop', HOST],
    ]);
    expect(sentOf(client, 'run-start')).toEqual([{ requestId: 'req-1', commandId: 'print' }]);
    expect(runner.selfId).toBe(GUEST);
    runner.dispose();
    runner.dispose();
    runner.start('print');
    expect(client.sent).toHaveLength(2);
  });

  it('reads commands and its own permission from the room', () => {
    const { client, roomDoc, runner } = guestRunner();
    let changes = 0;
    runner.onChange.on(() => {
      changes += 1;
    });
    roomDoc.getMap(ROOM_MAPS.runners).set(GUEST, true);
    expect(runner.canRun()).toBe(true);
    expect(runner.commands().size).toBe(0);
    expect(runner.isAvailable()).toBe(true);
    client.participants.delete(HOST);
    client.onParticipantLeft.emit(HOST);
    expect(runner.isAvailable()).toBe(false);
    expect(changes).toBe(2);
    runner.dispose();
  });

  it('accepts output and state only from the host, in order', () => {
    const { client, runner, outputs, states } = guestRunner();
    runner.start('print');
    const output = { commandId: 'print', runId: 'run1', stream: 'stdout' as const, chunk: 'a' };
    deliver(client, GUEST, 'run-output', { ...output, seq: 1, chunk: 'forged' });
    deliver(client, HOST, 'run-output', { ...output, seq: 1 });
    deliver(client, HOST, 'run-output', { ...output, seq: 1 });
    deliver(client, HOST, 'run-output', { ...output, seq: 2, chunk: 'b' });
    deliver(client, HOST, 'run-output', { ...output, runId: 'run2', seq: 1, chunk: 'c' });
    client.onMessage.emit({
      type: 'run-output',
      docId: ROOM,
      from: HOST,
      directed: false,
      payload: new Uint8Array([1]),
    });
    client.onMessage.emit({
      type: 'run-state',
      docId: ROOM,
      from: HOST,
      directed: false,
      payload: new Uint8Array([1]),
    });
    client.onMessage.emit({
      type: 'run-output',
      docId: 'other-doc',
      from: HOST,
      directed: false,
      payload: new Uint8Array([1]),
    });
    expect(outputs.map((event) => event.chunk)).toEqual(['a', 'b', 'c']);
    const state = {
      commandId: 'print',
      runId: null,
      state: 'denied' as const,
      exitCode: null,
      startedBy: null,
    };
    deliver(client, HOST, 'run-state', { ...state, requestId: 'req-1' });
    deliver(client, HOST, 'run-state', { ...state, requestId: 'req-1' });
    deliver(client, HOST, 'run-state', { ...state, requestId: null });
    expect(states.map((event) => event.requested)).toEqual([true, false, false]);
    runner.dispose();
  });
});
