import { decodeRoomKey, encodeRoomKey, idSchema, MAX_TOKEN_LENGTH } from '@coedit/protocol';

export interface Invite {
  readonly serverUrl: string;
  readonly roomId: string;
  readonly inviteToken: string;
  readonly key: Uint8Array;
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;

function serverOrigin(url: URL): string | null {
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
}

function originOf(server: string | null): string | null {
  if (server === null) {
    return null;
  }
  try {
    return serverOrigin(new URL(server));
  } catch {
    return null;
  }
}

function validInvite(
  serverUrl: string | null,
  roomId: string | null | undefined,
  inviteToken: string | null,
  fragment: string,
): Invite | null {
  const keyText = /^#?k=([A-Za-z0-9_-]+)$/.exec(fragment)?.[1];
  const key = keyText === undefined ? null : decodeRoomKey(keyText);
  if (
    serverUrl === null ||
    roomId === null ||
    roomId === undefined ||
    !idSchema.safeParse(roomId).success ||
    inviteToken === null ||
    inviteToken.length > MAX_TOKEN_LENGTH ||
    !TOKEN_PATTERN.test(inviteToken) ||
    key === null
  ) {
    return null;
  }
  return { serverUrl, roomId, inviteToken, key };
}

export function formatInviteLink(invite: Invite): string {
  const base = invite.serverUrl.replace(/\/+$/, '');
  return `${base}/j/${invite.roomId}?i=${invite.inviteToken}#k=${encodeRoomKey(invite.key)}`;
}

export function parseInviteLink(text: string): Invite | null {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  const match = /^\/j\/([^/]+)$/.exec(url.pathname);
  return validInvite(serverOrigin(url), match?.[1], url.searchParams.get('i'), url.hash);
}

export function parseJoinUri(query: string, fragment: string): Invite | null {
  const params = new URLSearchParams(query);
  return validInvite(originOf(params.get('s')), params.get('r'), params.get('i'), fragment);
}
