import { decodeDeviceKeyPair } from '@coedit/core';
import { generateDeviceKeyPair, toBase64Url, type DeviceKeyPair } from '@coedit/protocol';
import { z } from 'zod';

export const DEVICE_KEY_SECRET = 'coedit.deviceKey';

export interface SecretStore {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
}

const storedSchema = z.object({ publicKey: z.string(), secretKey: z.string() });

function decode(stored: string | undefined): DeviceKeyPair | null {
  if (stored === undefined) {
    return null;
  }
  try {
    const parsed = storedSchema.safeParse(JSON.parse(stored));
    return parsed.success ? decodeDeviceKeyPair(parsed.data) : null;
  } catch {
    return null;
  }
}

export async function loadDeviceKeys(secrets: SecretStore): Promise<DeviceKeyPair> {
  const existing = decode(await secrets.get(DEVICE_KEY_SECRET));
  if (existing !== null) {
    return existing;
  }
  const created = generateDeviceKeyPair();
  await secrets.store(
    DEVICE_KEY_SECRET,
    JSON.stringify({
      publicKey: toBase64Url(created.publicKey),
      secretKey: toBase64Url(created.secretKey),
    }),
  );
  return created;
}

export function roomKeySecret(roomId: string): string {
  return `coedit.roomKey.${roomId}`;
}
