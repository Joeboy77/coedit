import { readFile } from 'node:fs/promises';
import {
  AI_POLICY_MODES,
  AI_PROVIDER_NAMES,
  CREATE_ROOM_MODES,
  emailDomainSchema,
  githubLoginSchema,
  SIGN_IN_MODES,
  type RelayPolicyInfo,
  type RelayPolicyWithAi,
} from '@coedit/protocol';
import { z } from 'zod';
import { secureUrlSchema } from './auth/secureUrl.js';

const ssoSchema = z.strictObject({
  issuer: secureUrlSchema,
  clientId: z.string().min(1).max(256),
  name: z.string().trim().min(1).max(80).default('single sign-on'),
  scopes: z
    .array(z.string().regex(/^[A-Za-z0-9:_.-]{1,64}$/))
    .max(20)
    .default(['openid', 'email', 'profile']),
});

const aiSchema = z.strictObject({
  mode: z.enum(AI_POLICY_MODES).default('allow'),
  providers: z
    .array(z.enum(AI_PROVIDER_NAMES))
    .max(AI_PROVIDER_NAMES.length)
    .default([])
    .transform((providers) => [...new Set(providers)]),
});

const auditSchema = z.strictObject({
  path: z.string().min(1).max(1_024),
  retentionDays: z.number().int().positive().max(3_650).default(90),
});

export const policySchema = z
  .strictObject({
    signIn: z.enum(SIGN_IN_MODES).default('open'),
    createRooms: z.enum(CREATE_ROOM_MODES).default('anyone'),
    allowedGitHubOrgs: z.array(githubLoginSchema).max(50).default([]),
    allowedEmailDomains: z.array(emailDomainSchema).max(50).default([]),
    maxParticipants: z.number().int().positive().max(500).optional(),
    keepAlive: z.boolean().default(true),
    retentionDays: z.number().int().positive().max(3_650).optional(),
    sso: ssoSchema.optional(),
    audit: auditSchema.optional(),
    ai: aiSchema.default({ mode: 'allow', providers: [] }),
  })
  .refine(
    (policy) =>
      policy.sso !== undefined || (policy.signIn !== 'sso' && policy.createRooms !== 'sso'),
    {
      error: 'signIn or createRooms "sso" needs an "sso" section',
    },
  );

export type RelayPolicy = z.infer<typeof policySchema>;
export type SsoSettings = z.infer<typeof ssoSchema>;
export type AuditSettings = z.infer<typeof auditSchema>;

export const OPEN_POLICY: RelayPolicy = policySchema.parse({});

export interface VerifiedClaims {
  readonly github: string | null;
  readonly orgs: readonly string[];
  readonly emailDomains: readonly string[];
  readonly sso: { readonly issuer: string; readonly subject: string } | null;
}

export const NO_CLAIMS: VerifiedClaims = { github: null, orgs: [], emailDomains: [], sso: null };

export type PolicyDenial =
  'github_required' | 'sso_required' | 'org_not_allowed' | 'domain_not_allowed';

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyError';
  }
}

export async function loadPolicy(path: string | undefined): Promise<RelayPolicy> {
  if (path === undefined) {
    return OPEN_POLICY;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new PolicyError(`Could not read the policy file at ${path}.`);
  }
  const result = policySchema.safeParse(raw);
  if (!result.success) {
    throw new PolicyError(
      `Invalid policy file: ${result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    );
  }
  return result.data;
}

function meets(
  mode: 'open' | 'anyone' | 'github' | 'sso',
  claims: VerifiedClaims,
): PolicyDenial | null {
  if (mode === 'github' && claims.github === null) {
    return 'github_required';
  }
  if (mode === 'sso' && claims.sso === null) {
    return 'sso_required';
  }
  return null;
}

export function signInDenial(policy: RelayPolicy, claims: VerifiedClaims): PolicyDenial | null {
  const missing = meets(policy.signIn, claims);
  if (missing !== null) {
    return missing;
  }
  if (policy.allowedGitHubOrgs.length > 0) {
    if (claims.github === null) {
      return 'github_required';
    }
    if (!claims.orgs.some((org) => policy.allowedGitHubOrgs.includes(org))) {
      return 'org_not_allowed';
    }
  }
  if (
    policy.allowedEmailDomains.length > 0 &&
    !claims.emailDomains.some((domain) => policy.allowedEmailDomains.includes(domain))
  ) {
    return 'domain_not_allowed';
  }
  return null;
}

export function createRoomDenial(policy: RelayPolicy, claims: VerifiedClaims): PolicyDenial | null {
  return meets(policy.createRooms, claims);
}

export function githubScopesFor(policy: RelayPolicy): string[] {
  return policy.allowedGitHubOrgs.length > 0
    ? ['read:user', 'user:email', 'read:org']
    : ['read:user', 'user:email'];
}

export function policyInfo(policy: RelayPolicy): RelayPolicyInfo {
  return {
    signIn: policy.signIn,
    createRooms: policy.createRooms,
    sso: policy.sso === undefined ? null : { name: policy.sso.name },
    githubScopes: githubScopesFor(policy),
  };
}

export function policyInfoWithAi(policy: RelayPolicy): RelayPolicyWithAi {
  return { ...policyInfo(policy), ai: { mode: policy.ai.mode, providers: policy.ai.providers } };
}

export function domainOf(email: string): string | null {
  const at = email.lastIndexOf('@');
  const parsed = emailDomainSchema.safeParse(at < 0 ? '' : email.slice(at + 1));
  return parsed.success ? parsed.data : null;
}
