import { githubAccountSchema, type GitHubAccount } from '@coedit/protocol';
import { z } from 'zod';
import { domainOf } from '../policy.js';

export const GITHUB_TIMEOUT_MS = 5_000;

export interface GitHubIdentity {
  readonly account: GitHubAccount;
  readonly emailDomains: readonly string[];
  readonly orgs: readonly string[];
}

export type VerifyGitHub = (token: string) => Promise<GitHubIdentity | null>;

const userSchema = z.object({ login: z.string(), avatar_url: z.string() });
const emailsSchema = z.array(z.object({ email: z.string(), verified: z.boolean() }).loose());
const orgsSchema = z.array(z.object({ login: z.string() }).loose());

export function githubVerifier(apiUrl: string): VerifyGitHub {
  const base = apiUrl.replace(/\/+$/, '');
  const get = async (token: string, path: string): Promise<unknown> => {
    const response = await fetch(`${base}${path}`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'coedit-relay',
      },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    return response.ok ? response.json() : null;
  };
  const optional = async (token: string, path: string): Promise<unknown> =>
    get(token, path).catch(() => null);
  return async (token) => {
    try {
      const user = userSchema.safeParse(await get(token, '/user'));
      if (!user.success) {
        return null;
      }
      const account = githubAccountSchema.safeParse({
        login: user.data.login,
        avatarUrl: user.data.avatar_url,
      });
      if (!account.success) {
        return null;
      }
      const [emails, orgs] = await Promise.all([
        optional(token, '/user/emails'),
        optional(token, '/user/orgs?per_page=100'),
      ]);
      const parsedEmails = emailsSchema.safeParse(emails);
      const parsedOrgs = orgsSchema.safeParse(orgs);
      const emailDomains = parsedEmails.success
        ? parsedEmails.data
            .filter((entry) => entry.verified)
            .map((entry) => domainOf(entry.email))
            .filter((domain): domain is string => domain !== null)
        : [];
      return {
        account: account.data,
        emailDomains: [...new Set(emailDomains)],
        orgs: parsedOrgs.success ? parsedOrgs.data.map((org) => org.login.toLowerCase()) : [],
      };
    } catch {
      return null;
    }
  };
}
