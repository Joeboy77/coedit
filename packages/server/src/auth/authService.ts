import { randomBytes } from 'node:crypto';
import {
  DEVICE_PUBLIC_KEY_BYTES,
  fromBase64Url,
  profileSchema,
  SIGNATURE_BYTES,
  userIdFromPublicKey,
  verifyChallenge,
  type GitHubAccount,
  type Profile,
} from '@coedit/protocol';
import { z } from 'zod';
import type { TokenSigner } from './signedToken.js';

export const CHALLENGE_TTL_MS = 60_000;
export const SESSION_TTL_MS = 60 * 60_000;

const CHALLENGE_PURPOSE = 'challenge';
const SESSION_PURPOSE = 'session';

const challengeClaimsSchema = z.strictObject({
  nonce: z.string().min(16).max(64),
  exp: z.number().int(),
});

const sessionClaimsSchema = z.strictObject({
  sub: z.string(),
  profile: profileSchema,
  exp: z.number().int(),
});

export const authRequestSchema = z.strictObject({
  publicKey: z.string().min(1).max(128),
  challenge: z.string().min(1).max(512),
  signature: z.string().min(1).max(256),
  name: profileSchema.shape.name,
  githubToken: z.string().min(1).max(512).optional(),
});

export type AuthRequest = z.infer<typeof authRequestSchema>;

export interface Challenge {
  readonly challenge: string;
  readonly expiresAt: number;
}

export interface Session {
  readonly token: string;
  readonly userId: string;
  readonly expiresAt: number;
}

export interface Identity {
  readonly userId: string;
  readonly profile: Profile;
}

export type AuthFailure =
  'invalid_challenge' | 'invalid_key' | 'invalid_signature' | 'invalid_github_token';

export class AuthService {
  private readonly usedChallenges = new Map<string, number>();

  constructor(
    private readonly signer: TokenSigner,
    private readonly audience: string,
    private readonly now: () => number = Date.now,
  ) {}

  issueChallenge(): Challenge {
    const expiresAt = this.now() + CHALLENGE_TTL_MS;
    const challenge = this.signer.sign(CHALLENGE_PURPOSE, {
      nonce: randomBytes(18).toString('base64url'),
      exp: expiresAt,
    });
    return { challenge, expiresAt };
  }

  authenticate(request: AuthRequest, github: GitHubAccount | null = null): Session | AuthFailure {
    const now = this.now();
    this.forgetExpiredChallenges(now);
    const claims = challengeClaimsSchema.safeParse(
      this.signer.verify(CHALLENGE_PURPOSE, request.challenge),
    );
    if (!claims.success || claims.data.exp <= now || this.usedChallenges.has(claims.data.nonce)) {
      return 'invalid_challenge';
    }
    const publicKey = fromBase64Url(request.publicKey);
    const signature = fromBase64Url(request.signature);
    if (publicKey?.length !== DEVICE_PUBLIC_KEY_BYTES) {
      return 'invalid_key';
    }
    if (
      signature?.length !== SIGNATURE_BYTES ||
      !verifyChallenge(publicKey, this.audience, request.challenge, signature)
    ) {
      return 'invalid_signature';
    }
    this.usedChallenges.set(claims.data.nonce, claims.data.exp);
    const userId = userIdFromPublicKey(publicKey);
    const expiresAt = now + SESSION_TTL_MS;
    const token = this.signer.sign(SESSION_PURPOSE, {
      sub: userId,
      profile: { name: request.name, github },
      exp: expiresAt,
    });
    return { token, userId, expiresAt };
  }

  identify(token: string): Identity | null {
    const claims = sessionClaimsSchema.safeParse(this.signer.verify(SESSION_PURPOSE, token));
    if (!claims.success || claims.data.exp <= this.now()) {
      return null;
    }
    return { userId: claims.data.sub, profile: claims.data.profile };
  }

  private forgetExpiredChallenges(now: number): void {
    for (const [nonce, expiresAt] of this.usedChallenges) {
      if (expiresAt <= now) {
        this.usedChallenges.delete(nonce);
      }
    }
  }
}
