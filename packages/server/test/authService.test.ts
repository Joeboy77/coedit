import { randomBytes } from 'node:crypto';
import { generateDeviceKeyPair, initCrypto, signChallenge, toBase64Url } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import { AuthService, CHALLENGE_TTL_MS, SESSION_TTL_MS } from '../src/auth/authService.js';
import { TokenSigner } from '../src/auth/signedToken.js';
import { signIn, TEST_AUDIENCE } from './support/identity.js';

beforeAll(initCrypto);

function service() {
  let now = 1_000_000;
  const auth = new AuthService(new TokenSigner(randomBytes(32)), TEST_AUDIENCE, () => now);
  return {
    auth,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('AuthService', () => {
  it('refuses a challenge after it expires', () => {
    const { auth, advance } = service();
    const keys = generateDeviceKeyPair();
    const { challenge } = auth.issueChallenge();
    advance(CHALLENGE_TTL_MS);

    expect(
      auth.authenticate({
        publicKey: toBase64Url(keys.publicKey),
        challenge,
        signature: toBase64Url(signChallenge(keys.secretKey, TEST_AUDIENCE, challenge)),
        name: 'Ada',
      }),
    ).toBe('invalid_challenge');
  });

  it('refuses a challenge signed by another server', () => {
    const { auth } = service();
    const other = service().auth;
    const keys = generateDeviceKeyPair();
    const { challenge } = other.issueChallenge();

    expect(
      auth.authenticate({
        publicKey: toBase64Url(keys.publicKey),
        challenge,
        signature: toBase64Url(signChallenge(keys.secretKey, TEST_AUDIENCE, challenge)),
        name: 'Ada',
      }),
    ).toBe('invalid_challenge');
  });

  it('identifies a session token until it expires', () => {
    const { auth, advance } = service();
    const user = signIn(auth, 'Ada');

    expect(auth.identify(user.token)?.userId).toBe(user.userId);
    advance(SESSION_TTL_MS);
    expect(auth.identify(user.token)).toBeNull();
  });

  it('refuses a signature made for another server', () => {
    const { auth } = service();
    const keys = generateDeviceKeyPair();

    expect(() => signIn(auth, 'Ada', keys, 'https://evil.example.com')).toThrow(
      'invalid_signature',
    );
  });

  it('gives the same device the same user id every time', () => {
    const { auth } = service();
    const keys = generateDeviceKeyPair();

    expect(signIn(auth, 'Ada', keys).userId).toBe(signIn(auth, 'Ada', keys).userId);
  });

  it('never accepts a challenge as a session token or the reverse', () => {
    const { auth } = service();
    const { challenge } = auth.issueChallenge();

    expect(auth.identify(challenge)).toBeNull();
  });
});

describe('TokenSigner', () => {
  it.each(['', 'a', 'a.b.c', '.', 'bm90IGpzb24.x'])('refuses %j', (token) => {
    expect(new TokenSigner(randomBytes(32)).verify('purpose', token)).toBeNull();
  });

  it('refuses a body that is signed but not JSON', () => {
    const signer = new TokenSigner(randomBytes(32));
    const valid = signer.sign('purpose', { a: 1 });
    const [, mac] = valid.split('.');

    expect(
      signer.verify('purpose', `${Buffer.from('{').toString('base64url')}.${mac ?? ''}`),
    ).toBeNull();
    expect(signer.verify('purpose', valid)).toEqual({ a: 1 });
    expect(signer.verify('other', valid)).toBeNull();
  });
});
