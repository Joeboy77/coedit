import {
  CHANGES_CHUNK_BYTES,
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  type ReceivedMessage,
  type ReviewChanges,
} from '@coedit/core';
import { initCrypto, type Role } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  ChangesRequestError,
  ChangesSharer,
  requestChanges,
  type ChangesClient,
} from '../../src/review/changesShare.js';
import { joinChunks, splitChunks } from '../../src/session/chunks.js';

beforeAll(async () => {
  await initCrypto();
});

function pair(roles: Record<string, Role>) {
  const toHost = new Emitter<ReceivedMessage>();
  const toGuest = new Emitter<ReceivedMessage>();
  const client = (
    self: string,
    inbox: Emitter<ReceivedMessage>,
    outbox: Emitter<ReceivedMessage>,
  ): ChangesClient => ({
    onMessage: inbox,
    send: (type, docId, payload) => {
      queueMicrotask(() => {
        outbox.emit({ type, docId, from: self, directed: true, payload });
      });
    },
    roleOf: (userId) => roles[userId] ?? null,
    profileOf: (userId) => ({ name: `Name ${userId}`, github: null }),
  });
  return { host: client('host', toHost, toGuest), guest: client('ama', toGuest, toHost), toHost };
}

const BIG: ReviewChanges = {
  branch: 'main',
  files: [
    {
      path: 'src/big.ts',
      status: 'modified',
      original: 'x'.repeat(CHANGES_CHUNK_BYTES * 2),
      skipped: null,
    },
  ],
};

describe('chunks', () => {
  it('split and join bytes, and notice a missing chunk', () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const chunks = splitChunks(bytes, 2);
    expect(chunks.map((chunk) => [...chunk])).toEqual([[1, 2], [3, 4], [5]]);
    const all = new Map(chunks.map((chunk, index) => [index, chunk]));
    expect([...(joinChunks(all, 3) ?? [])]).toEqual([1, 2, 3, 4, 5]);
    all.delete(1);
    expect(joinChunks(all, 3)).toBeNull();
    expect(splitChunks(new Uint8Array(), 4)).toHaveLength(1);
  });
});

describe('changes sharing', () => {
  it('sends the changes in chunks once the host agrees', async () => {
    const { host, guest } = pair({ host: 'host', ama: 'viewer' });
    const asked: string[] = [];
    const sharer = new ChangesSharer('room1', host, {
      confirm: (name) => {
        asked.push(name);
        return Promise.resolve(true);
      },
      collect: () => Promise.resolve(BIG),
    });
    await expect(requestChanges('room1', 'host', guest).result).resolves.toEqual(BIG);
    expect(asked).toEqual(['Name ama']);
    sharer.dispose();
  });

  it.each([
    ['declined', false, () => Promise.resolve(BIG)],
    ['no_repository', true, () => Promise.resolve(null)],
    ['failed', true, () => Promise.reject(new Error('git broke'))],
  ] as const)('report %s', async (code, accept, collect) => {
    const { host, guest } = pair({ host: 'host', ama: 'editor' });
    const sharer = new ChangesSharer('room1', host, {
      confirm: () => Promise.resolve(accept),
      collect,
    });
    const error = await requestChanges('room1', 'host', guest).result.catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ChangesRequestError);
    expect((error as ChangesRequestError).code).toBe(code);
    sharer.dispose();
  });

  it('report changes too large to share', async () => {
    const { host, guest } = pair({ host: 'host', ama: 'editor' });
    const huge: ReviewChanges = {
      branch: null,
      files: Array.from({ length: 40 }, (_, index) => ({
        path: `f${String(index)}.ts`,
        status: 'modified' as const,
        original: 'y'.repeat(1024 * 1024),
        skipped: null,
      })),
    };
    const sharer = new ChangesSharer('room1', host, {
      confirm: () => Promise.resolve(true),
      collect: () => Promise.resolve(huge),
    });
    await expect(requestChanges('room1', 'host', guest).result).rejects.toMatchObject({
      code: 'too_large',
    });
    sharer.dispose();
  });

  it('ignore people outside the room, bad requests and repeated asks', async () => {
    const { host, toHost } = pair({ host: 'host' });
    let asked = 0;
    let release: (accept: boolean) => void = () => undefined;
    const sharer = new ChangesSharer('room1', host, {
      confirm: () => {
        asked += 1;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
      collect: () => Promise.resolve(BIG),
    });
    const request = encodeFilePayload('changes-request', { requestId: 'r1' });
    toHost.emit({
      type: 'changes-request',
      docId: 'room1',
      from: 'stranger',
      directed: true,
      payload: request,
    });
    toHost.emit({
      type: 'changes-request',
      docId: 'other',
      from: 'host',
      directed: true,
      payload: request,
    });
    await Promise.resolve();
    expect(asked).toBe(0);
    const roles: Record<string, Role> = { host: 'host', ama: 'viewer' };
    const member = { ...host, roleOf: (userId: string) => roles[userId] ?? null };
    sharer.dispose();
    const second = new ChangesSharer('room1', member, {
      confirm: () => {
        asked += 1;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
      collect: () => Promise.resolve(BIG),
    });
    toHost.emit({
      type: 'changes-request',
      docId: 'room1',
      from: 'ama',
      directed: true,
      payload: new Uint8Array([1]),
    });
    toHost.emit({
      type: 'changes-request',
      docId: 'room1',
      from: 'ama',
      directed: true,
      payload: request,
    });
    toHost.emit({
      type: 'changes-request',
      docId: 'room1',
      from: 'ama',
      directed: true,
      payload: request,
    });
    await Promise.resolve();
    expect(asked).toBe(1);
    release(false);
    second.dispose();
  });

  it('time out, cancel, and ignore answers that are not for this request', async () => {
    const { guest, toHost } = pair({ host: 'host', ama: 'viewer' });
    const sent: ReceivedMessage[] = [];
    toHost.on((message) => sent.push(message));
    await expect(requestChanges('room1', 'host', guest, 20).result).rejects.toMatchObject({
      code: 'timeout',
    });
    const pending = requestChanges('room1', 'host', guest);
    pending.cancel();
    await expect(pending.result).rejects.toMatchObject({ code: 'ended' });
    expect(
      sent.every((message) => decodeFilePayload('changes-request', message.payload) !== null),
    ).toBe(true);
  });

  it('fail on chunks that do not decode to changes', async () => {
    const { guest } = pair({ host: 'host', ama: 'viewer' });
    const inbox = guest.onMessage;
    let requestId = '';
    const spy: ChangesClient = {
      ...guest,
      send: (type, docId, payload) => {
        requestId = decodeFilePayload('changes-request', payload)?.requestId ?? '';
      },
    };
    const pending = requestChanges('room1', 'host', spy);
    const chunk = (from: string, docId: string, id: string) => ({
      type: 'changes-data' as const,
      docId,
      from,
      directed: true,
      payload: encodeFilePayload('changes-data', {
        requestId: id,
        ok: true,
        index: 0,
        total: 1,
        data: 'AAAA',
      }),
    });
    inbox.emit(chunk('host', 'room1', 'someone-else'));
    inbox.emit(chunk('mallory', 'room1', requestId));
    inbox.emit(chunk('host', 'other', requestId));
    inbox.emit(chunk('host', 'room1', requestId));
    await expect(pending.result).rejects.toMatchObject({ code: 'failed' });
  });
});
