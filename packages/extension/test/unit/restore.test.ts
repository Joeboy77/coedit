import { encodeRoomKey, generateRoomKey, initCrypto } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  clearRestore,
  loadRestore,
  RESTORE_MAX_AGE_MS,
  RESTORE_SECRET,
  saveRestore,
} from '../../src/guest/restore.js';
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

beforeAll(async () => {
  await initCrypto();
});

describe('session restore record', () => {
  it('round-trips the invite through secret storage', async () => {
    const secrets = memorySecrets();
    const key = generateRoomKey();
    const invite = {
      serverUrl: 'https://relay.example.com',
      roomId: 'room1',
      inviteToken: 'tok',
      key,
    };
    await saveRestore(secrets, invite, 1_000);
    const restored = await loadRestore(secrets, 2_000);
    expect(restored?.roomId).toBe('room1');
    expect(restored?.inviteToken).toBe('tok');
    expect(restored === null ? null : encodeRoomKey(restored.key)).toBe(encodeRoomKey(key));
  });

  it('drops a record that is too old', async () => {
    const secrets = memorySecrets();
    const invite = {
      serverUrl: 'https://relay.example.com',
      roomId: 'room1',
      inviteToken: 'tok',
      key: generateRoomKey(),
    };
    await saveRestore(secrets, invite, 0);
    expect(await loadRestore(secrets, RESTORE_MAX_AGE_MS + 1)).toBeNull();
    expect(secrets.values.has(RESTORE_SECRET)).toBe(false);
  });

  it('drops a record that does not parse', async () => {
    const secrets = memorySecrets();
    await secrets.store(RESTORE_SECRET, '{not json');
    expect(await loadRestore(secrets, 0)).toBeNull();
    await secrets.store(RESTORE_SECRET, JSON.stringify({ roomId: 'x' }));
    expect(await loadRestore(secrets, 0)).toBeNull();
    expect(secrets.values.has(RESTORE_SECRET)).toBe(false);
  });

  it('is absent until saved and after clearing', async () => {
    const secrets = memorySecrets();
    expect(await loadRestore(secrets, 0)).toBeNull();
    await saveRestore(
      secrets,
      { serverUrl: 's', roomId: 'r', inviteToken: 't', key: generateRoomKey() },
      0,
    );
    await clearRestore(secrets);
    expect(await loadRestore(secrets, 0)).toBeNull();
  });
});
