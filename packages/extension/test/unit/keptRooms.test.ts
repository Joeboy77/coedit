import { generateRoomKey, initCrypto } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  forgetKeptRoom,
  KEPT_ROOM_MAX_AGE_MS,
  KEPT_ROOMS_SECRET,
  loadKeptRooms,
  MAX_KEPT_ROOMS,
  saveKeptRoom,
  type KeptRoom,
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

function room(roomId: string, savedAt = 1_000): KeptRoom {
  return {
    serverUrl: 'https://relay.example.com',
    roomId,
    hostToken: `host-${roomId}`,
    inviteToken: `invite-${roomId}`,
    key: generateRoomKey(),
    root: 'file:///work/project',
    onlyFiles: null,
    savedAt,
  };
}

beforeAll(async () => {
  await initCrypto();
});

describe('kept rooms', () => {
  it('round-trips rooms through secret storage, newest first', async () => {
    const secrets = memorySecrets();
    const first = room('one');
    const second = { ...room('two'), onlyFiles: ['a.ts'] };
    await saveKeptRoom(secrets, first);
    await saveKeptRoom(secrets, second);
    const loaded = await loadKeptRooms(secrets, 2_000);
    expect(loaded.map((kept) => kept.roomId)).toEqual(['two', 'one']);
    expect(loaded[0]?.onlyFiles).toEqual(['a.ts']);
    expect(loaded[1]?.key).toEqual(first.key);
  });

  it('replaces a room saved again and forgets rooms on request', async () => {
    const secrets = memorySecrets();
    await saveKeptRoom(secrets, room('one', 1));
    await saveKeptRoom(secrets, room('one', 2));
    expect((await loadKeptRooms(secrets, 3)).map((kept) => kept.savedAt)).toEqual([2]);
    await forgetKeptRoom(secrets, 'missing');
    await forgetKeptRoom(secrets, 'one');
    expect(secrets.values.has(KEPT_ROOMS_SECRET)).toBe(false);
  });

  it('applies concurrent saves and removals one after another', async () => {
    const secrets = memorySecrets();
    const slow: SecretStore = {
      get: async (key) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return secrets.get(key);
      },
      store: async (key, value) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await secrets.store(key, value);
      },
      delete: async (key) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await secrets.delete(key);
      },
    };
    await Promise.all([
      saveKeptRoom(slow, room('one')),
      saveKeptRoom(slow, room('two')),
      forgetKeptRoom(slow, 'one'),
      saveKeptRoom(slow, room('three')),
    ]);
    expect((await loadKeptRooms(slow, 2_000)).map((kept) => kept.roomId)).toEqual(['three', 'two']);
  });

  it('stores an empty list when deleting the record does not take', async () => {
    const secrets = memorySecrets();
    const ignoringDelete: SecretStore = { ...secrets, delete: () => Promise.resolve() };
    await saveKeptRoom(ignoringDelete, room('one'));
    await forgetKeptRoom(ignoringDelete, 'one');
    expect(secrets.values.get(KEPT_ROOMS_SECRET)).toBe('[]');
    expect(await loadKeptRooms(ignoringDelete, 2_000)).toEqual([]);
  });

  it('fails when the record cannot be forgotten at all', async () => {
    const secrets = memorySecrets();
    await saveKeptRoom(secrets, room('one'));
    const stuck: SecretStore = {
      ...secrets,
      store: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    };
    await expect(forgetKeptRoom(stuck, 'one')).rejects.toThrow('still stored');
    expect(await loadKeptRooms(secrets, 2_000)).toHaveLength(1);
  });

  it('drops expired, unreadable and surplus records', async () => {
    const secrets = memorySecrets();
    for (let index = 0; index < MAX_KEPT_ROOMS + 2; index += 1) {
      await saveKeptRoom(secrets, room(`r${String(index)}`, index));
    }
    expect(await loadKeptRooms(secrets, 0)).toHaveLength(MAX_KEPT_ROOMS);
    const stale = memorySecrets();
    await saveKeptRoom(stale, room('old', 0));
    expect(await loadKeptRooms(stale, KEPT_ROOM_MAX_AGE_MS + 1)).toEqual([]);
    expect(stale.values.has(KEPT_ROOMS_SECRET)).toBe(false);
    const broken = memorySecrets();
    broken.values.set(KEPT_ROOMS_SECRET, JSON.stringify([{ ...room('x'), key: 'short' }, 5]));
    expect(await loadKeptRooms(broken, 1_000)).toEqual([]);
    broken.values.set(KEPT_ROOMS_SECRET, '{not json');
    expect(await loadKeptRooms(broken, 1_000)).toEqual([]);
    broken.values.set(KEPT_ROOMS_SECRET, '{"a":1}');
    expect(await loadKeptRooms(broken, 1_000)).toEqual([]);
  });
});
