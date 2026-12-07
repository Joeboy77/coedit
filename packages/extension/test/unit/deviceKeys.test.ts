import { initCrypto } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DEVICE_KEY_SECRET,
  loadDeviceKeys,
  roomKeySecret,
  type SecretStore,
} from '../../src/identity/deviceKeys.js';

beforeAll(initCrypto);

function memorySecrets(initial: Record<string, string> = {}): SecretStore & {
  values: Map<string, string>;
} {
  const values = new Map(Object.entries(initial));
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

describe('device keys', () => {
  it('are created once and reused from secret storage', async () => {
    const secrets = memorySecrets();
    const first = await loadDeviceKeys(secrets);
    const second = await loadDeviceKeys(secrets);

    expect(second).toEqual(first);
    expect(secrets.values.has(DEVICE_KEY_SECRET)).toBe(true);
  });

  it.each(['not json', '{"publicKey":"a"}', '{"publicKey":"a","secretKey":"b"}'])(
    'are replaced when the stored value %j is unusable',
    async (stored) => {
      const secrets = memorySecrets({ [DEVICE_KEY_SECRET]: stored });
      const keys = await loadDeviceKeys(secrets);

      expect(keys.publicKey).toHaveLength(32);
      expect(secrets.values.get(DEVICE_KEY_SECRET)).not.toBe(stored);
    },
  );

  it('name room key secrets per room', () => {
    expect(roomKeySecret('abc')).toBe('coedit.roomKey.abc');
  });
});
