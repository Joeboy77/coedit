import { encodeRoomKey, generateRoomKey, initCrypto } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import { formatInviteLink, parseInviteLink, parseJoinUri } from '../../src/session/inviteLink.js';

beforeAll(initCrypto);

function invite() {
  return {
    serverUrl: 'https://relay.example.com',
    roomId: 'Room_1-a',
    inviteToken: 'Invite_Token-1',
    key: generateRoomKey(),
  };
}

describe('invite links', () => {
  it('round-trip through the landing page format', () => {
    const value = invite();
    const link = formatInviteLink(value);

    expect(link).toBe(
      `https://relay.example.com/j/Room_1-a?i=Invite_Token-1#k=${encodeRoomKey(value.key)}`,
    );
    expect(parseInviteLink(`  ${link}\n`)).toEqual(value);
  });

  it('keep only the origin of the server and drop trailing slashes', () => {
    const value = { ...invite(), serverUrl: 'https://relay.example.com/' };

    expect(parseInviteLink(formatInviteLink(value))?.serverUrl).toBe('https://relay.example.com');
  });

  it.each([
    ['not a url', 'hello'],
    ['another scheme', 'ftp://relay.example.com/j/room?i=t#k=AAAA'],
    ['another path', 'https://relay.example.com/x/room?i=t#k=AAAA'],
    ['no invite', 'https://relay.example.com/j/room#k=AAAA'],
    ['no key', 'https://relay.example.com/j/room?i=t'],
    ['a bad invite token', 'https://relay.example.com/j/room?i=a%20b#k=AAAA'],
  ])('reject %s', (_label, text) => {
    expect(parseInviteLink(text)).toBeNull();
  });

  it('reject a key of the wrong length', () => {
    const value = invite();
    const link = formatInviteLink(value).replace(/#k=.*/, '#k=AAAA');

    expect(parseInviteLink(link)).toBeNull();
  });
});

describe('vscode join links', () => {
  it('read the server, room, invite and fragment key', () => {
    const value = invite();
    const query = new URLSearchParams({
      s: 'https://relay.example.com',
      r: value.roomId,
      i: value.inviteToken,
    }).toString();

    expect(parseJoinUri(query, `k=${encodeRoomKey(value.key)}`)).toEqual(value);
  });

  it.each([
    ['a missing server', 'r=room&i=t'],
    ['an invalid server', 's=nonsense&r=room&i=t'],
    ['a javascript server', 's=javascript:alert(1)&r=room&i=t'],
    ['an invalid room', 's=https://relay.example.com&r=a/b&i=t'],
  ])('reject %s', (_label, query) => {
    expect(parseJoinUri(query, `k=${encodeRoomKey(generateRoomKey())}`)).toBeNull();
  });
});
