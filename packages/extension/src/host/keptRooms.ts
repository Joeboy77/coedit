import { decodeRoomKey, encodeRoomKey } from '@coedit/protocol';
import { z } from 'zod';
import type { SecretStore } from '../identity/deviceKeys.js';
import { inviteStateSchema, type InviteState } from '../session/hostInvites.js';

export const KEPT_ROOMS_STATE = 'coedit.keptRooms';
export const KEPT_ROOM_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_KEPT_ROOMS = 20;

export interface KeptRoom {
  readonly serverUrl: string;
  readonly roomId: string;
  readonly hostToken: string;
  readonly invites: InviteState;
  readonly key: Uint8Array;
  readonly root: string;
  readonly onlyPaths: readonly string[] | null;
  readonly excluded: readonly string[];
  readonly savedAt: number;
}

export interface StateStore {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

const entrySchema = z.strictObject({
  serverUrl: z.string().min(1),
  roomId: z.string().min(1),
  root: z.string().min(1),
  onlyPaths: z.array(z.string()).nullable(),
  excluded: z.array(z.string()),
  savedAt: z.number().int().nonnegative(),
});

const secretSchema = z.strictObject({
  hostToken: z.string().min(1),
  invites: inviteStateSchema,
  key: z.string().min(1),
});

type KeptEntry = z.infer<typeof entrySchema>;

export function keptRoomSecret(roomId: string): string {
  return `coedit.keptRoom.${roomId}`;
}

function secretOf(room: KeptRoom): string {
  return JSON.stringify({
    hostToken: room.hostToken,
    invites: room.invites,
    key: encodeRoomKey(room.key),
  });
}

function entryOf(room: KeptRoom): KeptEntry {
  return {
    serverUrl: room.serverUrl,
    roomId: room.roomId,
    root: room.root,
    onlyPaths: room.onlyPaths === null ? null : [...room.onlyPaths],
    excluded: [...room.excluded],
    savedAt: room.savedAt,
  };
}

function parseSecret(stored: string | undefined): z.infer<typeof secretSchema> | null {
  if (stored === undefined) {
    return null;
  }
  try {
    const parsed = secretSchema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export class KeptRooms {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly written = new Map<string, string>();
  private known: KeptEntry[] | null = null;

  constructor(
    private readonly secrets: SecretStore,
    private readonly state: StateStore,
  ) {}

  async load(now: number): Promise<KeptRoom[]> {
    return this.serially(async () => {
      const entries = this.entries();
      const fresh = entries.filter((entry) => now - entry.savedAt <= KEPT_ROOM_MAX_AGE_MS);
      if (fresh.length !== entries.length) {
        await this.writeEntries(fresh);
        await this.deleteSecrets(entries.filter((entry) => !fresh.includes(entry)));
      }
      const rooms: KeptRoom[] = [];
      for (const entry of fresh) {
        const name = keptRoomSecret(entry.roomId);
        const secret = parseSecret(this.written.get(name) ?? (await this.secrets.get(name)));
        const key = secret === null ? null : decodeRoomKey(secret.key);
        if (secret !== null && key !== null) {
          rooms.push({
            ...entry,
            hostToken: secret.hostToken,
            invites: secret.invites,
            key,
          });
        }
      }
      return rooms;
    });
  }

  async save(room: KeptRoom): Promise<void> {
    await this.serially(async () => {
      const name = keptRoomSecret(room.roomId);
      const secret = secretOf(room);
      this.written.set(name, secret);
      await this.secrets.store(name, secret);
      const entries = [
        entryOf(room),
        ...this.entries().filter((entry) => entry.roomId !== room.roomId),
      ];
      await this.writeEntries(entries.slice(0, MAX_KEPT_ROOMS));
      await this.deleteSecrets(entries.slice(MAX_KEPT_ROOMS));
    });
  }

  async forget(roomId: string): Promise<void> {
    await this.serially(async () => {
      const entries = this.entries();
      await this.writeEntries(entries.filter((entry) => entry.roomId !== roomId));
      await this.deleteSecret(roomId);
    });
  }

  private entries(): KeptEntry[] {
    this.known ??= this.stored();
    return [...this.known];
  }

  private stored(): KeptEntry[] {
    const parsed = z.array(z.unknown()).safeParse(this.state.get(KEPT_ROOMS_STATE));
    if (!parsed.success) {
      return [];
    }
    return parsed.data.flatMap((value) => {
      const entry = entrySchema.safeParse(value);
      return entry.success ? [entry.data] : [];
    });
  }

  private async writeEntries(entries: readonly KeptEntry[]): Promise<void> {
    this.known = [...entries];
    await this.state.update(KEPT_ROOMS_STATE, entries);
  }

  private async deleteSecrets(entries: readonly KeptEntry[]): Promise<void> {
    for (const entry of entries) {
      await this.deleteSecret(entry.roomId);
    }
  }

  private async deleteSecret(roomId: string): Promise<void> {
    const name = keptRoomSecret(roomId);
    this.written.delete(name);
    await this.secrets.delete(name);
  }

  private async serially<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }
}
