import { beforeAll, describe, expect, it } from 'vitest';
import {
  authAudience,
  DEVICE_PUBLIC_KEY_BYTES,
  DEVICE_SECRET_KEY_BYTES,
  generateDeviceKeyPair,
  SIGNATURE_BYTES,
  signChallenge,
  userIdFromPublicKey,
  verifyChallenge,
} from '../src/crypto.js';
import { idSchema } from '../src/ids.js';
import { canEdit } from '../src/roles.js';

beforeAll(async () => {
  const { initCrypto } = await import('../src/crypto.js');
  await initCrypto();
});

const AUDIENCE = 'https://relay.example.com';

describe('device keys', () => {
  it('generate Ed25519 key pairs of the expected sizes', () => {
    const pair = generateDeviceKeyPair();
    expect(pair.publicKey).toHaveLength(DEVICE_PUBLIC_KEY_BYTES);
    expect(pair.secretKey).toHaveLength(DEVICE_SECRET_KEY_BYTES);
  });

  it('derive a stable, valid user id from the public key', () => {
    const pair = generateDeviceKeyPair();
    const userId = userIdFromPublicKey(pair.publicKey);
    expect(idSchema.safeParse(userId).success).toBe(true);
    expect(userId).toHaveLength(16);
    expect(userIdFromPublicKey(pair.publicKey)).toBe(userId);
    expect(userIdFromPublicKey(generateDeviceKeyPair().publicKey)).not.toBe(userId);
  });

  it('verify a signature over the challenge', () => {
    const pair = generateDeviceKeyPair();
    const signature = signChallenge(pair.secretKey, AUDIENCE, 'challenge');
    expect(signature).toHaveLength(SIGNATURE_BYTES);
    expect(verifyChallenge(pair.publicKey, AUDIENCE, 'challenge', signature)).toBe(true);
  });

  it('reject a signature for another challenge, key or tampered bytes', () => {
    const pair = generateDeviceKeyPair();
    const signature = signChallenge(pair.secretKey, AUDIENCE, 'challenge');
    const tampered = Uint8Array.from(signature);
    tampered[0] = (tampered[0] ?? 0) ^ 1;
    expect(verifyChallenge(pair.publicKey, AUDIENCE, 'other', signature)).toBe(false);
    expect(
      verifyChallenge(generateDeviceKeyPair().publicKey, AUDIENCE, 'challenge', signature),
    ).toBe(false);
    expect(verifyChallenge(pair.publicKey, AUDIENCE, 'challenge', tampered)).toBe(false);
  });

  it('reject keys and signatures of the wrong size', () => {
    const pair = generateDeviceKeyPair();
    const signature = signChallenge(pair.secretKey, AUDIENCE, 'challenge');
    expect(verifyChallenge(pair.publicKey.subarray(1), AUDIENCE, 'challenge', signature)).toBe(
      false,
    );
    expect(verifyChallenge(pair.publicKey, AUDIENCE, 'challenge', signature.subarray(1))).toBe(
      false,
    );
  });
});

describe('auth audience', () => {
  it('binds a signature to the server it was made for', () => {
    const pair = generateDeviceKeyPair();
    const signature = signChallenge(pair.secretKey, AUDIENCE, 'challenge');

    expect(
      verifyChallenge(pair.publicKey, 'https://evil.example.com', 'challenge', signature),
    ).toBe(false);
  });

  it('reduces a server url to its origin', () => {
    expect(authAudience('https://Relay.Example.com:443/base/?x=1#y')).toBe(
      'https://relay.example.com',
    );
    expect(authAudience('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080');
  });
});

describe('roles', () => {
  it('let hosts and editors edit, but not viewers', () => {
    expect(canEdit('host')).toBe(true);
    expect(canEdit('editor')).toBe(true);
    expect(canEdit('viewer')).toBe(false);
  });
});
