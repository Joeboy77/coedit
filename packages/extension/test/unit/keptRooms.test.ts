import { generateRoomKey, initCrypto } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  KEPT_ROOM_MAX_AGE_MS,
  KEPT_ROOMS_STATE,
  keptRoomSecret,
  KeptRooms,
  MAX_KEPT_ROOMS,
  type KeptRoom,
  type StateStore,
} from '../../src/host/keptRooms.js';
import type { SecretStore } from '../../src/identity/deviceKeys.js';

function memorySecrets(): SecretStore & { readonly values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    get: (key) => Promise.resolve(values.get(key)),
    store: (key, value) => {
      values.set(key, value);
      return Promise.resolve();
    },
    delete: (key) => {
      values.delete(key);
      return Promise.resolve();
    },
  };
}

function memoryState(): StateStore & { readonly values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  return {
    values,
    get: (key) => values.get(key),
    update: (key, value) => {
      values.set(key, value);
      return Promise.resolve();
    },
  };
}

function room(roomId: string, savedAt = 1_000): KeptRoom {
  return {
    serverUrl: 'https://relay.example.com',
    roomId,
    hostToken: `host-${roomId}`,
    invites: {
      issued: [
        { inviteId: `i-${roomId}`, inviteToken: `invite-${roomId}`, expiresAt: null, createdAt: 1 },
      ],
      currentId: `i-${roomId}`,
    },
    key: generateRoomKey(),
    root: 'file:///work/project',
    onlyPaths: null,
    excluded: [],
    savedAt,
  };
}

function delayed(secrets: SecretStore): SecretStore {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
  return {
    get: async (key) => {
      await pause();
      return secrets.get(key);
    },
    store: async (key, value) => {
      await pause();
      await secrets.store(key, value);
    },
    delete: async (key) => {
      await pause();
      await secrets.delete(key);
    },
  };
}

beforeAll(async () => {
  await initCrypto();
});

describe('kept rooms', () => {
  it('keeps the list in state and only tokens and keys in secrets, newest first', async () => {
    const secrets = memorySecrets();
    const state = memoryState();
    const kept = new KeptRooms(secrets, state);
    const first = room('one');
    await kept.save(first);
    await kept.save({ ...room('two'), onlyPaths: ['a.ts'] });
    const loaded = await kept.load(2_000);
    expect(loaded.map((entry) => entry.roomId)).toEqual(['two', 'one']);
    expect(loaded[0]?.onlyPaths).toEqual(['a.ts']);
    expect(loaded[1]?.key).toEqual(first.key);
    expect(JSON.stringify(state.values.get(KEPT_ROOMS_STATE))).not.toContain('host-one');
    expect(secrets.values.get(keptRoomSecret('one'))).toContain('host-one');
  });

  it('replaces a room saved again and forgets rooms on request', async () => {
    const secrets = memorySecrets();
    const kept = new KeptRooms(secrets, memoryState());
    await kept.save(room('one', 1));
    await kept.save(room('one', 2));
    expect((await kept.load(3)).map((entry) => entry.savedAt)).toEqual([2]);
    await kept.forget('missing');
    await kept.forget('one');
    expect(await kept.load(3)).toEqual([]);
    expect(secrets.values.size).toBe(0);
  });

  it('applies concurrent saves and removals one after another', async () => {
    const kept = new KeptRooms(delayed(memorySecrets()), memoryState());
    await Promise.all([
      kept.save(room('one')),
      kept.save(room('two')),
      kept.forget('one'),
      kept.save(room('three')),
    ]);
    expect((await kept.load(2_000)).map((entry) => entry.roomId)).toEqual(['three', 'two']);
  });

  it('never brings back a forgotten room when secret reads are stale', async () => {
    const secrets = memorySecrets();
    const state = memoryState();
    const stale: SecretStore = { ...secrets, get: () => Promise.resolve(undefined) };
    const kept = new KeptRooms(stale, state);
    await kept.save(room('one'));
    await kept.forget('one');
    await kept.save(room('two'));
    expect(state.values.get(KEPT_ROOMS_STATE)).toEqual([
      expect.objectContaining({ roomId: 'two' }),
    ]);
  });

  it('reads back rooms it saved even when secret reads lag behind writes', async () => {
    const secrets = memorySecrets();
    const lagging: SecretStore = { ...secrets, get: () => Promise.resolve(undefined) };
    const kept = new KeptRooms(lagging, memoryState());
    await kept.save(room('one'));
    expect((await kept.load(2_000)).map((entry) => entry.roomId)).toEqual(['one']);
    await kept.forget('one');
    expect(await kept.load(2_000)).toEqual([]);
  });

  it('trusts its own list when global state reads lag behind writes', async () => {
    const state = memoryState();
    const lagging: StateStore = {
      get: () => undefined,
      update: (key, value) => state.update(key, value),
    };
    const kept = new KeptRooms(memorySecrets(), lagging);
    await kept.save(room('one'));
    await kept.forget('one');
    await kept.save(room('two'));
    expect((await kept.load(2_000)).map((entry) => entry.roomId)).toEqual(['two']);
    expect(state.values.get(KEPT_ROOMS_STATE)).toEqual([
      expect.objectContaining({ roomId: 'two' }),
    ]);
  });

  it('skips rooms whose secret is missing or unreadable without dropping them', async () => {
    const secrets = memorySecrets();
    const state = memoryState();
    const writer = new KeptRooms(secrets, state);
    await writer.save(room('one'));
    await writer.save(room('two'));
    const kept = new KeptRooms(secrets, state);
    secrets.values.delete(keptRoomSecret('one'));
    secrets.values.set(keptRoomSecret('two'), '{not json');
    expect(await kept.load(2_000)).toEqual([]);
    secrets.values.set(
      keptRoomSecret('two'),
      JSON.stringify({ hostToken: 'h', invites: { issued: [], currentId: null }, key: 'short' }),
    );
    expect(await kept.load(2_000)).toEqual([]);
    expect(state.values.get(KEPT_ROOMS_STATE)).toHaveLength(2);
  });

  it('drops expired, malformed and surplus entries', async () => {
    const secrets = memorySecrets();
    const kept = new KeptRooms(secrets, memoryState());
    for (let index = 0; index < MAX_KEPT_ROOMS + 2; index += 1) {
      await kept.save(room(`r${String(index)}`, index));
    }
    expect(await kept.load(0)).toHaveLength(MAX_KEPT_ROOMS);
    expect(secrets.values.size).toBe(MAX_KEPT_ROOMS);
    const staleSecrets = memorySecrets();
    const stale = new KeptRooms(staleSecrets, memoryState());
    await stale.save(room('old', 0));
    expect(await stale.load(KEPT_ROOM_MAX_AGE_MS + 1)).toEqual([]);
    expect(staleSecrets.values.size).toBe(0);
    for (const stored of [[{ roomId: 'x' }, 5], { a: 1 }]) {
      const state = memoryState();
      state.values.set(KEPT_ROOMS_STATE, stored);
      expect(await new KeptRooms(memorySecrets(), state).load(1_000)).toEqual([]);
    }
  });
});
