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
import { NO_CLAIMS, type VerifiedClaims } from '../policy.js';
import type { GitHubIdentity } from './github.js';
import type { TokenSigner } from './signedToken.js';

export const CHALLENGE_TTL_MS = 60_000;
export const SESSION_TTL_MS = 60 * 60_000;
export const SSO_GRANT_TTL_MS = 12 * 60 * 60_000;

const CHALLENGE_PURPOSE = 'challenge';
const SESSION_PURPOSE = 'session';
const SSO_PURPOSE = 'sso';

const shortText = z.string().min(1).max(512);

const verifiedSchema = z.strictObject({
  github: z.string().nullable(),
  orgs: z.array(z.string()).max(100),
  emailDomains: z.array(z.string()).max(100),
  sso: z.strictObject({ issuer: shortText, subject: shortText }).nullable(),
});

const ssoClaimsSchema = z.strictObject({
  pk: z.string().min(1).max(128),
  iss: shortText,
  sub: shortText,
  domain: z.string().max(253).nullable(),
  exp: z.number().int(),
});

const challengeClaimsSchema = z.strictObject({
  nonce: z.string().min(16).max(64),
  exp: z.number().int(),
});

const sessionClaimsSchema = z.strictObject({
  sub: z.string(),
  profile: profileSchema,
  exp: z.number().int(),
  verified: verifiedSchema.optional(),
});

export const authRequestSchema = z.strictObject({
  publicKey: z.string().min(1).max(128),
  challenge: z.string().min(1).max(512),
  signature: z.string().min(1).max(256),
  name: profileSchema.shape.name,
  githubToken: z.string().min(1).max(512).optional(),
  ssoToken: z.string().min(1).max(2_048).optional(),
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
  readonly claims: VerifiedClaims;
}

export interface SsoIdentity {
  readonly issuer: string;
  readonly subject: string;
  readonly emailDomain: string | null;
}

export interface SsoGrant {
  readonly ssoToken: string;
  readonly expiresAt: number;
}

export type AuthFailure =
  | 'invalid_challenge'
  | 'invalid_key'
  | 'invalid_signature'
  | 'invalid_github_token'
  | 'invalid_sso_token';

export interface Authenticated extends Session {
  readonly claims: VerifiedClaims;
}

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

  issueSsoGrant(publicKey: string, identity: SsoIdentity): SsoGrant {
    const expiresAt = this.now() + SSO_GRANT_TTL_MS;
    const ssoToken = this.signer.sign(SSO_PURPOSE, {
      pk: publicKey,
      iss: identity.issuer,
      sub: identity.subject,
      domain: identity.emailDomain,
      exp: expiresAt,
    });
    return { ssoToken, expiresAt };
  }

  authenticate(
    request: AuthRequest,
    github: GitHubIdentity | null = null,
  ): Authenticated | AuthFailure {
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
    let sso: z.infer<typeof ssoClaimsSchema> | null = null;
    if (request.ssoToken !== undefined) {
      const parsed = ssoClaimsSchema.safeParse(this.signer.verify(SSO_PURPOSE, request.ssoToken));
      if (!parsed.success || parsed.data.exp <= now || parsed.data.pk !== request.publicKey) {
        return 'invalid_sso_token';
      }
      sso = parsed.data;
    }
    this.usedChallenges.set(claims.data.nonce, claims.data.exp);
    const userId = userIdFromPublicKey(publicKey);
    const expiresAt = now + SESSION_TTL_MS;
    const ssoDomain = sso?.domain ?? null;
    const verified: VerifiedClaims = {
      github: github?.account.login.toLowerCase() ?? null,
      orgs: github?.orgs ?? [],
      emailDomains: [
        ...new Set([...(github?.emailDomains ?? []), ...(ssoDomain === null ? [] : [ssoDomain])]),
      ],
      sso: sso === null ? null : { issuer: sso.iss, subject: sso.sub },
    };
    const account: GitHubAccount | null = github?.account ?? null;
    const token = this.signer.sign(SESSION_PURPOSE, {
      sub: userId,
      profile: { name: request.name, github: account },
      exp: expiresAt,
      verified,
    });
    return { token, userId, expiresAt, claims: verified };
  }

  identify(token: string): Identity | null {
    const claims = sessionClaimsSchema.safeParse(this.signer.verify(SESSION_PURPOSE, token));
    if (!claims.success || claims.data.exp <= this.now()) {
      return null;
    }
    return {
      userId: claims.data.sub,
      profile: claims.data.profile,
      claims: claims.data.verified ?? NO_CLAIMS,
    };
  }

  private forgetExpiredChallenges(now: number): void {
    for (const [nonce, expiresAt] of this.usedChallenges) {
      if (expiresAt <= now) {
        this.usedChallenges.delete(nonce);
      }
    }
  }
}
