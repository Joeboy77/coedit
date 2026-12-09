import {
  generateDeviceKeyPair,
  signChallenge,
  toBase64Url,
  type DeviceKeyPair,
} from '@coedit/protocol';
import type { AuthService } from '../../src/auth/authService.js';
import type { GitHubIdentity } from '../../src/auth/github.js';

export interface TestUser {
  readonly userId: string;
  readonly token: string;
  readonly keys: DeviceKeyPair;
}

export const TEST_AUDIENCE = 'https://relay.example.com';

export function signIn(
  auth: AuthService,
  name: string,
  keys = generateDeviceKeyPair(),
  audience = TEST_AUDIENCE,
  github: GitHubIdentity | null = null,
): TestUser {
  const { challenge } = auth.issueChallenge();
  const session = auth.authenticate(
    {
      publicKey: toBase64Url(keys.publicKey),
      challenge,
      signature: toBase64Url(signChallenge(keys.secretKey, audience, challenge)),
      name,
    },
    github,
  );
  if (typeof session === 'string') {
    throw new Error(session);
  }
  return { userId: session.userId, token: session.token, keys };
}
