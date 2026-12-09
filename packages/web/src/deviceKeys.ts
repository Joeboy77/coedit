import { decodeDeviceKeyPair } from '@coedit/core';
import { generateDeviceKeyPair, toBase64Url, type DeviceKeyPair } from '@coedit/protocol';

export const DEVICE_KEY_ITEM = 'coedit.deviceKey';
export const DISPLAY_NAME_ITEM = 'coedit.displayName';

export type KeyStorage = Pick<Storage, 'getItem' | 'setItem'>;

function stored(storage: KeyStorage): DeviceKeyPair | null {
  const raw = storage.getItem(DEVICE_KEY_ITEM);
  if (raw === null) {
    return null;
  }
  try {
    const value = JSON.parse(raw) as { publicKey?: unknown; secretKey?: unknown };
    return typeof value.publicKey === 'string' && typeof value.secretKey === 'string'
      ? decodeDeviceKeyPair({ publicKey: value.publicKey, secretKey: value.secretKey })
      : null;
  } catch {
    return null;
  }
}

export function loadDeviceKeys(storage: KeyStorage): DeviceKeyPair {
  const existing = stored(storage);
  if (existing !== null) {
    return existing;
  }
  const keys = generateDeviceKeyPair();
  storage.setItem(
    DEVICE_KEY_ITEM,
    JSON.stringify({
      publicKey: toBase64Url(keys.publicKey),
      secretKey: toBase64Url(keys.secretKey),
    }),
  );
  return keys;
}
