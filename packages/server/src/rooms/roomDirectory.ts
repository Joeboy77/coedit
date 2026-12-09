import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  guestRoleSchema,
  idSchema,
  roomRestrictionSchema,
  type GuestRole,
  type Role,
  type RoomRestriction,
} from '@coedit/protocol';
import { z } from 'zod';

export const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_INVITES_PER_ROOM = 50;

export interface Invite {
  readonly inviteId: string;
  readonly inviteToken: string;
  readonly expiresAt: number | null;
}

export interface CreatedRoom {
  readonly roomId: string;
  readonly hostToken: string;
  readonly invite: Invite;
}

interface StoredInvite {
  readonly inviteId: string;
  readonly hash: Buffer;
  readonly expiresAt: number | null;
}

interface RoomRecord {
  readonly roomId: string;
  readonly hostUserId: string;
  readonly hostTokenHash: Buffer;
  readonly invites: Map<string, StoredInvite>;
  readonly members: Map<string, GuestRole>;
  readonly banned: Set<string>;
  connections: number;
  idleSince: number;
  hostAwaySince: number | null;
  keepAlive: boolean;
  restriction: RoomRestriction | null;
}

export interface SavedRoom {
  readonly roomId: string;
  readonly hostUserId: string;
  readonly state: string;
}

const hashText = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const savedStateSchema = z.strictObject({
  hostTokenHash: hashText,
  invites: z
    .array(
      z.strictObject({
        inviteId: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
        hash: hashText,
        expiresAt: z.number().int().nullable(),
      }),
    )
    .max(MAX_INVITES_PER_ROOM),
  members: z.record(idSchema, guestRoleSchema),
  banned: z.array(idSchema),
  restriction: roomRestrictionSchema.nullable().optional(),
});

export type HostCheck = 'ok' | 'not_found' | 'forbidden';

export interface RoomDirectoryOptions {
  readonly maxRooms: number;
  readonly idleRoomMs: number;
  readonly now?: () => number;
  readonly onSavedChange?: (roomId: string) => void;
}

function secret(): string {
  return randomBytes(24).toString('base64url');
}

function hashOf(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

function sameHash(first: Buffer, second: Buffer): boolean {
  return first.length === second.length && timingSafeEqual(first, second);
}

export class RoomDirectory {
  private readonly rooms = new Map<string, RoomRecord>();
  private readonly now: () => number;

  constructor(private readonly options: RoomDirectoryOptions) {
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.rooms.size;
  }

  has(roomId: string): boolean {
    return this.rooms.has(roomId);
  }

  create(hostUserId: string): CreatedRoom | null {
    this.sweep();
    if (this.rooms.size >= this.options.maxRooms) {
      return null;
    }
    const roomId = randomBytes(16).toString('base64url');
    const hostToken = secret();
    const record: RoomRecord = {
      roomId,
      hostUserId,
      hostTokenHash: hashOf(hostToken),
      invites: new Map(),
      members: new Map(),
      banned: new Set(),
      connections: 0,
      idleSince: this.now(),
      hostAwaySince: null,
      keepAlive: false,
      restriction: null,
    };
    this.rooms.set(roomId, record);
    return { roomId, hostToken, invite: this.addInvite(record, DEFAULT_INVITE_TTL_MS) };
  }

  checkHost(roomId: string, userId: string): HostCheck {
    const record = this.rooms.get(roomId);
    if (record === undefined) {
      return 'not_found';
    }
    return record.hostUserId === userId ? 'ok' : 'forbidden';
  }

  hostOf(roomId: string): string | null {
    return this.rooms.get(roomId)?.hostUserId ?? null;
  }

  createInvite(roomId: string, ttlMs: number | null): Invite | null {
    const record = this.rooms.get(roomId);
    if (record === undefined || record.invites.size >= MAX_INVITES_PER_ROOM) {
      return null;
    }
    const invite = this.addInvite(record, ttlMs);
    this.changed(record);
    return invite;
  }

  revokeInvite(roomId: string, inviteId: string): boolean {
    const record = this.rooms.get(roomId);
    if (record?.invites.delete(inviteId) !== true) {
      return false;
    }
    this.changed(record);
    return true;
  }

  delete(roomId: string): boolean {
    return this.rooms.delete(roomId);
  }

  isHostToken(roomId: string, userId: string, hostToken: string): boolean {
    const record = this.rooms.get(roomId);
    return record?.hostUserId === userId && sameHash(record.hostTokenHash, hashOf(hostToken));
  }

  isValidInvite(roomId: string, inviteToken: string): boolean {
    const record = this.rooms.get(roomId);
    if (record === undefined) {
      return false;
    }
    const hash = hashOf(inviteToken);
    const now = this.now();
    return [...record.invites.values()].some(
      (invite) =>
        sameHash(invite.hash, hash) && (invite.expiresAt === null || invite.expiresAt > now),
    );
  }

  roleOf(roomId: string, userId: string): Role | null {
    const record = this.rooms.get(roomId);
    if (record === undefined) {
      return null;
    }
    if (record.hostUserId === userId) {
      return 'host';
    }
    return record.members.get(userId) ?? null;
  }

  isBanned(roomId: string, userId: string): boolean {
    return this.rooms.get(roomId)?.banned.has(userId) ?? false;
  }

  admit(roomId: string, userId: string, role: GuestRole): void {
    const record = this.rooms.get(roomId);
    if (record !== undefined && record.hostUserId !== userId && !record.banned.has(userId)) {
      record.members.set(userId, role);
      this.changed(record);
    }
  }

  setRole(roomId: string, userId: string, role: GuestRole): boolean {
    const record = this.rooms.get(roomId);
    if (record?.members.has(userId) !== true) {
      return false;
    }
    record.members.set(userId, role);
    this.changed(record);
    return true;
  }

  ban(roomId: string, userId: string): void {
    const record = this.rooms.get(roomId);
    if (record !== undefined && record.hostUserId !== userId) {
      record.members.delete(userId);
      record.banned.add(userId);
      this.changed(record);
    }
  }

  connected(roomId: string): void {
    const record = this.rooms.get(roomId);
    if (record !== undefined) {
      record.connections += 1;
    }
  }

  disconnected(roomId: string): void {
    const record = this.rooms.get(roomId);
    if (record !== undefined) {
      record.connections = Math.max(0, record.connections - 1);
      if (record.connections === 0) {
        record.idleSince = this.now();
      }
    }
  }

  hostConnected(roomId: string): void {
    const record = this.rooms.get(roomId);
    if (record !== undefined) {
      record.hostAwaySince = null;
    }
  }

  hostDisconnected(roomId: string): void {
    const record = this.rooms.get(roomId);
    if (record !== undefined) {
      record.hostAwaySince = this.now();
    }
  }

  hostAwayFor(roomId: string): number | null {
    const since = this.rooms.get(roomId)?.hostAwaySince ?? null;
    return since === null ? null : Math.max(0, this.now() - since);
  }

  sweep(): string[] {
    const cutoff = this.now() - this.options.idleRoomMs;
    const removed: string[] = [];
    for (const record of this.rooms.values()) {
      if (!record.keepAlive && record.connections === 0 && record.idleSince <= cutoff) {
        this.rooms.delete(record.roomId);
        removed.push(record.roomId);
      }
    }
    return removed;
  }

  isKeepAlive(roomId: string): boolean {
    return this.rooms.get(roomId)?.keepAlive ?? false;
  }

  setKeepAlive(roomId: string, keepAlive: boolean): boolean {
    const record = this.rooms.get(roomId);
    if (record === undefined) {
      return false;
    }
    record.keepAlive = keepAlive;
    if (!keepAlive) {
      record.idleSince = this.now();
    }
    return true;
  }

  restrictionOf(roomId: string): RoomRestriction | null {
    return this.rooms.get(roomId)?.restriction ?? null;
  }

  setRestriction(roomId: string, restriction: RoomRestriction | null): boolean {
    const record = this.rooms.get(roomId);
    if (record === undefined) {
      return false;
    }
    record.restriction = restriction;
    this.changed(record);
    return true;
  }

  save(roomId: string): SavedRoom | null {
    const record = this.rooms.get(roomId);
    if (record === undefined) {
      return null;
    }
    const state: z.infer<typeof savedStateSchema> = {
      hostTokenHash: record.hostTokenHash.toString('base64url'),
      invites: [...record.invites.values()].map((invite) => ({
        inviteId: invite.inviteId,
        hash: invite.hash.toString('base64url'),
        expiresAt: invite.expiresAt,
      })),
      members: Object.fromEntries(record.members),
      banned: [...record.banned],
      restriction: record.restriction,
    };
    return { roomId, hostUserId: record.hostUserId, state: JSON.stringify(state) };
  }

  restore(saved: SavedRoom): boolean {
    if (this.rooms.has(saved.roomId) || !idSchema.safeParse(saved.hostUserId).success) {
      return false;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(saved.state);
    } catch {
      return false;
    }
    const result = savedStateSchema.safeParse(parsed);
    if (!result.success) {
      return false;
    }
    const state = result.data;
    this.rooms.set(saved.roomId, {
      roomId: saved.roomId,
      hostUserId: saved.hostUserId,
      hostTokenHash: Buffer.from(state.hostTokenHash, 'base64url'),
      invites: new Map(
        state.invites.map((invite) => [
          invite.inviteId,
          {
            inviteId: invite.inviteId,
            hash: Buffer.from(invite.hash, 'base64url'),
            expiresAt: invite.expiresAt,
          },
        ]),
      ),
      members: new Map(Object.entries(state.members)),
      banned: new Set(state.banned),
      connections: 0,
      idleSince: this.now(),
      hostAwaySince: this.now(),
      keepAlive: true,
      restriction: state.restriction ?? null,
    });
    return true;
  }

  private changed(record: RoomRecord): void {
    if (record.keepAlive) {
      this.options.onSavedChange?.(record.roomId);
    }
  }

  private addInvite(record: RoomRecord, ttlMs: number | null): Invite {
    const inviteToken = secret();
    const invite: StoredInvite = {
      inviteId: randomBytes(9).toString('base64url'),
      hash: hashOf(inviteToken),
      expiresAt: ttlMs === null ? null : this.now() + ttlMs,
    };
    record.invites.set(invite.inviteId, invite);
    return { inviteId: invite.inviteId, inviteToken, expiresAt: invite.expiresAt };
  }
}
