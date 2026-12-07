import { decodeRoomKey, encodeRoomKey } from '@coedit/protocol';
import { z } from 'zod';
import type { SecretStore } from '../identity/deviceKeys.js';

export const KEPT_ROOMS_SECRET = 'coedit.keptRooms';
export const KEPT_ROOM_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_KEPT_ROOMS = 20;

export interface KeptRoom {
  readonly serverUrl: string;
  readonly roomId: string;
  readonly hostToken: string;
  readonly inviteToken: string;
  readonly key: Uint8Array;
  readonly root: string;
  readonly onlyFiles: readonly string[] | null;
  readonly savedAt: number;
}

const recordSchema = z.strictObject({
  serverUrl: z.string().min(1),
  roomId: z.string().min(1),
  hostToken: z.string().min(1),
  inviteToken: z.string().min(1),
  key: z.string().min(1),
  root: z.string().min(1),
  onlyFiles: z.array(z.string()).nullable(),
  savedAt: z.number().int().nonnegative(),
});

type KeptRecord = z.infer<typeof recordSchema>;

const queues = new WeakMap<SecretStore, Promise<unknown>>();

export const FORGET_ATTEMPTS = 3;

async function serially<T>(secrets: SecretStore, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(secrets) ?? Promise.resolve();
  const next = previous.then(work, work);
  queues.set(
    secrets,
    next.catch(() => undefined),
  );
  return next;
}

function parseRecords(stored: string | undefined): KeptRecord[] {
  if (stored === undefined) {
    return [];
  }
  try {
    const parsed = z.array(z.unknown()).safeParse(JSON.parse(stored));
    if (!parsed.success) {
      return [];
    }
    return parsed.data.flatMap((value) => {
      const record = recordSchema.safeParse(value);
      return record.success ? [record.data] : [];
    });
  } catch {
    return [];
  }
}

function toRoom(record: KeptRecord): KeptRoom | null {
  const key = decodeRoomKey(record.key);
  return key === null ? null : { ...record, key };
}

function toRecord(room: KeptRoom): KeptRecord {
  return {
    ...room,
    onlyFiles: room.onlyFiles === null ? null : [...room.onlyFiles],
    key: encodeRoomKey(room.key),
  };
}

async function writeRecords(
  secrets: SecretStore,
  records: readonly KeptRecord[],
  deleteWhenEmpty = true,
): Promise<void> {
  if (records.length === 0 && deleteWhenEmpty) {
    await secrets.delete(KEPT_ROOMS_SECRET);
    return;
  }
  await secrets.store(KEPT_ROOMS_SECRET, JSON.stringify(records));
}

export async function loadKeptRooms(secrets: SecretStore, now: number): Promise<KeptRoom[]> {
  return serially(secrets, () => loadNow(secrets, now));
}

async function loadNow(secrets: SecretStore, now: number): Promise<KeptRoom[]> {
  const records = parseRecords(await secrets.get(KEPT_ROOMS_SECRET));
  const fresh = records.filter((record) => now - record.savedAt <= KEPT_ROOM_MAX_AGE_MS);
  const rooms = fresh.flatMap((record) => {
    const room = toRoom(record);
    return room === null ? [] : [room];
  });
  if (rooms.length !== records.length) {
    await writeRecords(secrets, rooms.map(toRecord));
  }
  return rooms;
}

export async function saveKeptRoom(secrets: SecretStore, room: KeptRoom): Promise<void> {
  await serially(secrets, () => saveNow(secrets, room));
}

async function saveNow(secrets: SecretStore, room: KeptRoom): Promise<void> {
  const others = parseRecords(await secrets.get(KEPT_ROOMS_SECRET)).filter(
    (record) => record.roomId !== room.roomId,
  );
  const records = [toRecord(room), ...others].slice(0, MAX_KEPT_ROOMS);
  await writeRecords(secrets, records);
}

export async function forgetKeptRoom(secrets: SecretStore, roomId: string): Promise<void> {
  await serially(secrets, () => forgetNow(secrets, roomId));
}

async function forgetNow(secrets: SecretStore, roomId: string): Promise<void> {
  for (let attempt = 0; attempt < FORGET_ATTEMPTS; attempt += 1) {
    const records = parseRecords(await secrets.get(KEPT_ROOMS_SECRET));
    const remaining = records.filter((record) => record.roomId !== roomId);
    if (remaining.length === records.length) {
      return;
    }
    await writeRecords(secrets, remaining, attempt === 0);
  }
  throw new Error('The kept room is still stored after forgetting it.');
}
