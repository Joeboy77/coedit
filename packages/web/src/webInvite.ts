import { decodeRoomKey, idSchema, MAX_TOKEN_LENGTH } from '@coedit/protocol';

export interface WebInvite {
  readonly serverUrl: string;
  readonly roomId: string;
  readonly inviteToken: string;
  readonly key: Uint8Array;
}

export interface PageLocation {
  readonly origin: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;

export function parseWebInvite(location: PageLocation): WebInvite | null {
  const roomId = /^\/w\/([^/]+)$/.exec(location.pathname)?.[1];
  const inviteToken = new URLSearchParams(location.search).get('i');
  const keyText = /^#k=([A-Za-z0-9_-]+)$/.exec(location.hash)?.[1];
  const key = keyText === undefined ? null : decodeRoomKey(keyText);
  if (
    roomId === undefined ||
    !idSchema.safeParse(roomId).success ||
    inviteToken === null ||
    inviteToken.length > MAX_TOKEN_LENGTH ||
    !TOKEN_PATTERN.test(inviteToken) ||
    key === null
  ) {
    return null;
  }
  return { serverUrl: location.origin, roomId, inviteToken, key };
}

export function relaySocketUrl(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/ws`;
  url.search = '';
  url.hash = '';
  return url.toString();
}
