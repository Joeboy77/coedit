import { beforeAll, describe, expect, it } from 'vitest';
import {
  decodeRoomKey,
  encodeRoomKey,
  fromBase64Url,
  generateRoomKey,
  initCrypto,
  open,
  randomId,
  ROOM_KEY_BYTES,
  seal,
} from '../src/crypto.js';

const text = new TextEncoder();

beforeAll(async () => {
  await initCrypto();
});

describe('crypto', () => {
  it('opens what it seals', () => {
    const key = generateRoomKey();
    const associated = text.encode('header');
    const { nonce, ciphertext } = seal(key, associated, text.encode('secret code'));

    expect(open(key, associated, nonce, ciphertext)).toEqual(text.encode('secret code'));
  });

  it('uses a fresh nonce for every message', () => {
    const key = generateRoomKey();
    const first = seal(key, new Uint8Array(0), text.encode('same'));
    const second = seal(key, new Uint8Array(0), text.encode('same'));

    expect(first.nonce).not.toEqual(second.nonce);
    expect(first.ciphertext).not.toEqual(second.ciphertext);
  });

  it('refuses a different key', () => {
    const { nonce, ciphertext } = seal(generateRoomKey(), new Uint8Array(0), text.encode('x'));

    expect(open(generateRoomKey(), new Uint8Array(0), nonce, ciphertext)).toBeNull();
  });

  it('refuses changed associated data', () => {
    const key = generateRoomKey();
    const { nonce, ciphertext } = seal(key, text.encode('doc-a'), text.encode('x'));

    expect(open(key, text.encode('doc-b'), nonce, ciphertext)).toBeNull();
  });

  it('refuses a modified ciphertext', () => {
    const key = generateRoomKey();
    const { nonce, ciphertext } = seal(key, new Uint8Array(0), text.encode('x'));
    const tampered = ciphertext.slice();
    tampered[0] = (tampered[0] ?? 0) ^ 1;

    expect(open(key, new Uint8Array(0), nonce, tampered)).toBeNull();
  });

  it('refuses a nonce or key of the wrong size', () => {
    const key = generateRoomKey();
    const { nonce, ciphertext } = seal(key, new Uint8Array(0), text.encode('x'));

    expect(open(key, new Uint8Array(0), nonce.subarray(1), ciphertext)).toBeNull();
    expect(open(key.subarray(1), new Uint8Array(0), nonce, ciphertext)).toBeNull();
  });

  it('round-trips a room key through its link form', () => {
    const key = generateRoomKey();
    const encoded = encodeRoomKey(key);

    expect(encoded).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(decodeRoomKey(encoded)).toEqual(key);
  });

  it.each([
    ['a key that is too short', 'abc'],
    ['a key with invalid characters', `${'a'.repeat(42)}=`],
    ['an empty key', ''],
  ])('rejects %s', (_label, encoded) => {
    expect(decodeRoomKey(encoded)).toBeNull();
  });

  it('rejects malformed base64url', () => {
    expect(fromBase64Url('a')).toBeNull();
  });

  it('creates url-safe random ids of the requested strength', () => {
    expect(randomId()).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(randomId(8)).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(randomId()).not.toBe(randomId());
  });

  it('generates keys of the documented size', () => {
    expect(generateRoomKey()).toHaveLength(ROOM_KEY_BYTES);
  });
});
