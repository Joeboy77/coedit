import type { InviteExpiry, IssuedInvite } from '../session/hostInvites.js';

export const EXPIRY_LABELS: Readonly<Record<InviteExpiry, string>> = {
  '1h': 'Expires in 1 hour',
  '24h': 'Expires in 24 hours',
  '7d': 'Expires in 7 days',
  never: 'Never expires',
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function plural(count: number, unit: string): string {
  return `${String(count)} ${unit}${count === 1 ? '' : 's'}`;
}

export function timeLeft(expiresAt: number | null, now: number): string {
  if (expiresAt === null) {
    return 'never expires';
  }
  const left = Math.max(0, expiresAt - now);
  if (left >= DAY_MS) {
    return `expires in ${plural(Math.floor(left / DAY_MS), 'day')}`;
  }
  if (left >= HOUR_MS) {
    return `expires in ${plural(Math.floor(left / HOUR_MS), 'hour')}`;
  }
  return `expires in ${plural(Math.max(1, Math.ceil(left / MINUTE_MS)), 'minute')}`;
}

export function describeInvite(
  invite: IssuedInvite,
  currentId: string | null,
  now: number,
  formatTime: (at: number) => string,
): { label: string; description: string } {
  return {
    label: `Link made at ${formatTime(invite.createdAt)}`,
    description: `${timeLeft(invite.expiresAt, now)}${invite.inviteId === currentId ? ', the link you copy' : ''}`,
  };
}

export function revokedMessage(count: number): string {
  return `Revoked ${plural(count, 'invite link')}. People already in the room stay until you remove them.`;
}
