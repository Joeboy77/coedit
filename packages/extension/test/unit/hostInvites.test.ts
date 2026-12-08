import type { RelayInvite } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import { HostInvites, type InviteApi } from '../../src/session/hostInvites.js';
import { describeInvite, revokedMessage, timeLeft } from '../../src/ui/inviteText.js';

const HOUR = 60 * 60_000;

function fakeApi(clock: { now: number }): InviteApi & {
  readonly ttls: (number | null)[];
  readonly revoked: string[];
} {
  const ttls: (number | null)[] = [];
  const revoked: string[] = [];
  let next = 0;
  return {
    ttls,
    revoked,
    create: (ttlSeconds) => {
      ttls.push(ttlSeconds);
      next += 1;
      const invite: RelayInvite = {
        inviteId: `id${String(next)}`,
        inviteToken: `token${String(next)}`,
        expiresAt: ttlSeconds === null ? null : clock.now + ttlSeconds * 1_000,
      };
      return Promise.resolve(invite);
    },
    revoke: (inviteId) => {
      revoked.push(inviteId);
      return Promise.resolve();
    },
  };
}

const FIRST = { inviteId: 'id0', inviteToken: 'token0', expiresAt: 7 * 24 * HOUR, createdAt: 0 };

describe('HostInvites', () => {
  it('makes the newest link current and sends the chosen expiry', async () => {
    const clock = { now: 0 };
    const api = fakeApi(clock);
    const invites = new HostInvites(api, { issued: [FIRST], currentId: 'id0' }, () => clock.now);
    expect(invites.current?.inviteId).toBe('id0');
    clock.now = 1_000;
    await invites.create('1h');
    await invites.create('never');
    expect(api.ttls).toEqual([3_600, null]);
    expect(invites.current?.inviteToken).toBe('token2');
    expect(invites.active().map((invite) => invite.inviteId)).toEqual(['id2', 'id1', 'id0']);
  });

  it('forgets expired links and has no current link once it expires', async () => {
    const clock = { now: 0 };
    const invites = new HostInvites(
      fakeApi(clock),
      { issued: [], currentId: null },
      () => clock.now,
    );
    await invites.create('1h');
    clock.now = HOUR - 1;
    expect(invites.current?.inviteId).toBe('id1');
    clock.now = HOUR;
    expect(invites.current).toBeNull();
    expect(invites.state()).toEqual({ issued: [], currentId: null });
  });

  it('revokes only known links and clears the current one when it is revoked', async () => {
    const clock = { now: 0 };
    const api = fakeApi(clock);
    const invites = new HostInvites(api, { issued: [FIRST], currentId: 'id0' }, () => clock.now);
    await invites.create('24h');
    expect(await invites.revoke(['id0', 'missing'])).toBe(1);
    expect(invites.current?.inviteId).toBe('id1');
    expect(await invites.revoke(['id1'])).toBe(1);
    expect(api.revoked).toEqual(['id0', 'id1']);
    expect(invites.current).toBeNull();
    expect(invites.state()).toEqual({ issued: [], currentId: null });
  });

  it('keeps a link when the server refuses to revoke it', async () => {
    const invites = new HostInvites(
      {
        create: () => Promise.reject(new Error('offline')),
        revoke: () => Promise.reject(new Error('offline')),
      },
      { issued: [FIRST], currentId: 'id0' },
      () => 0,
    );
    await expect(invites.revoke(['id0'])).rejects.toThrow('offline');
    await expect(invites.create('7d')).rejects.toThrow('offline');
    expect(invites.current?.inviteId).toBe('id0');
  });
});

describe('invite text', () => {
  it('describes how long a link has left', () => {
    expect(timeLeft(null, 0)).toBe('never expires');
    expect(timeLeft(3 * 24 * HOUR, 0)).toBe('expires in 3 days');
    expect(timeLeft(24 * HOUR, 0)).toBe('expires in 1 day');
    expect(timeLeft(7 * 24 * HOUR - 50, 0)).toBe('expires in 7 days');
    expect(timeLeft(HOUR * 23 + 40 * 60_000, 0)).toBe('expires in 24 hours');
    expect(timeLeft(2 * HOUR + 5, 0)).toBe('expires in 2 hours');
    expect(timeLeft(90_000, 0)).toBe('expires in 2 minutes');
    expect(timeLeft(10, 0)).toBe('expires in 1 minute');
  });

  it('marks the link that Copy Invite Link uses', () => {
    const format = (at: number) => `t${String(at)}`;
    expect(describeInvite(FIRST, 'id0', 0, format)).toEqual({
      label: 'Link made at t0',
      description: 'expires in 7 days, the link you copy',
    });
    expect(describeInvite(FIRST, null, 0, format).description).toBe('expires in 7 days');
    expect(revokedMessage(1)).toBe(
      'Revoked 1 invite link. People already in the room stay until you remove them.',
    );
    expect(revokedMessage(2)).toContain('2 invite links');
  });
});
