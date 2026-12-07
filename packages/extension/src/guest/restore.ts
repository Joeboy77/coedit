import { decodeRoomKey, encodeRoomKey } from '@coedit/protocol';
import { z } from 'zod';
import type { SecretStore } from '../identity/deviceKeys.js';
import type { Invite } from '../session/inviteLink.js';

export const RESTORE_SECRET = 'coedit.restore';
export const RESTORE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const recordSchema = z.strictObject({
  serverUrl: z.string().min(1),
  roomId: z.string().min(1),
  inviteToken: z.string().min(1),
  key: z.string().min(1),
  savedAt: z.number().int().nonnegative(),
});

export async function saveRestore(
  secrets: SecretStore,
  invite: Invite,
  now: number,
): Promise<void> {
  await secrets.store(
    RESTORE_SECRET,
    JSON.stringify({
      serverUrl: invite.serverUrl,
      roomId: invite.roomId,
      inviteToken: invite.inviteToken,
      key: encodeRoomKey(invite.key),
      savedAt: now,
    }),
  );
}

export async function clearRestore(secrets: SecretStore): Promise<void> {
  await secrets.delete(RESTORE_SECRET);
}

function parseRecord(stored: string): z.infer<typeof recordSchema> | null {
  try {
    const parsed = recordSchema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function loadRestore(secrets: SecretStore, now: number): Promise<Invite | null> {
  const stored = await secrets.get(RESTORE_SECRET);
  if (stored === undefined) {
    return null;
  }
  const record = parseRecord(stored);
  const key = record === null ? null : decodeRoomKey(record.key);
  if (record === null || key === null || now - record.savedAt > RESTORE_MAX_AGE_MS) {
    await clearRestore(secrets);
    return null;
  }
  return {
    serverUrl: record.serverUrl,
    roomId: record.roomId,
    inviteToken: record.inviteToken,
    key,
  };
}
