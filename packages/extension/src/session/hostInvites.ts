import type { RelayInvite } from '@coedit/core';
import { z } from 'zod';

export const INVITE_EXPIRIES = ['1h', '24h', '7d', 'never'] as const;
export type InviteExpiry = (typeof INVITE_EXPIRIES)[number];
export const DEFAULT_INVITE_EXPIRY: InviteExpiry = '7d';

export const EXPIRY_SECONDS: Readonly<Record<InviteExpiry, number | null>> = {
  '1h': 60 * 60,
  '24h': 24 * 60 * 60,
  '7d': 7 * 24 * 60 * 60,
  never: null,
};

export const issuedInviteSchema = z.strictObject({
  inviteId: z.string().min(1),
  inviteToken: z.string().min(1),
  expiresAt: z.number().int().nullable(),
  createdAt: z.number().int().nonnegative(),
});

export const inviteStateSchema = z.strictObject({
  issued: z.array(issuedInviteSchema).max(50),
  currentId: z.string().min(1).nullable(),
});

export type IssuedInvite = z.infer<typeof issuedInviteSchema>;
export type InviteState = z.infer<typeof inviteStateSchema>;

export interface InviteApi {
  create(ttlSeconds: number | null): Promise<RelayInvite>;
  revoke(inviteId: string): Promise<void>;
}

export function issued(invite: RelayInvite, createdAt: number): IssuedInvite {
  return {
    inviteId: invite.inviteId,
    inviteToken: invite.inviteToken,
    expiresAt: invite.expiresAt,
    createdAt,
  };
}

export class HostInvites {
  private list: IssuedInvite[];
  private currentId: string | null;

  constructor(
    private readonly api: InviteApi,
    state: InviteState,
    private readonly now: () => number = Date.now,
  ) {
    this.list = [...state.issued];
    this.currentId = state.currentId;
  }

  get current(): IssuedInvite | null {
    return this.active().find((invite) => invite.inviteId === this.currentId) ?? null;
  }

  active(): IssuedInvite[] {
    const now = this.now();
    return this.list
      .filter((invite) => invite.expiresAt === null || invite.expiresAt > now)
      .sort((left, right) => right.createdAt - left.createdAt);
  }

  state(): InviteState {
    const issuedNow = this.active();
    return {
      issued: issuedNow,
      currentId: issuedNow.some((invite) => invite.inviteId === this.currentId)
        ? this.currentId
        : null,
    };
  }

  async create(expiry: InviteExpiry): Promise<IssuedInvite> {
    const invite = issued(await this.api.create(EXPIRY_SECONDS[expiry]), this.now());
    this.list = [invite, ...this.active()];
    this.currentId = invite.inviteId;
    return invite;
  }

  async revoke(inviteIds: readonly string[]): Promise<number> {
    let revoked = 0;
    for (const inviteId of inviteIds) {
      if (!this.list.some((invite) => invite.inviteId === inviteId)) {
        continue;
      }
      await this.api.revoke(inviteId);
      this.list = this.list.filter((invite) => invite.inviteId !== inviteId);
      if (this.currentId === inviteId) {
        this.currentId = null;
      }
      revoked += 1;
    }
    return revoked;
  }
}
