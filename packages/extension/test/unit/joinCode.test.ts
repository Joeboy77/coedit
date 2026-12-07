import { generateRoomKey, initCrypto } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import { formatJoinCode, parseJoinCode } from '../../src/session/joinCode.js';

beforeAll(async () => {
  await initCrypto();
});

describe('join codes', () => {
  it('round-trips a room id and key', () => {
    const key = generateRoomKey();
    const text = formatJoinCode({ roomId: 'AbC_12-z', key });

    expect(text).toMatch(/^AbC_12-z#k=[A-Za-z0-9_-]{43}$/);
    expect(parseJoinCode(text)).toEqual({ roomId: 'AbC_12-z', key });
  });

  it('ignores surrounding whitespace from copying and pasting', () => {
    const key = generateRoomKey();

    expect(parseJoinCode(`  ${formatJoinCode({ roomId: 'room', key })}\n`)?.roomId).toBe('room');
  });

  it.each([
    ['an empty string', ''],
    ['a missing key', 'room'],
    ['a short key', 'room#k=abc'],
    ['a room id with a slash', `a/b#k=${'A'.repeat(43)}`],
    ['a key with padding', `room#k=${'A'.repeat(42)}=`],
  ])('rejects %s', (_label, text) => {
    expect(parseJoinCode(text)).toBeNull();
  });
});
