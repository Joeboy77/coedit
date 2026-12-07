import { githubAccountSchema, type GitHubAccount } from '@coedit/protocol';
import { z } from 'zod';

export const GITHUB_TIMEOUT_MS = 5_000;

export type VerifyGitHub = (token: string) => Promise<GitHubAccount | null>;

const userSchema = z.object({ login: z.string(), avatar_url: z.string() });

export function githubVerifier(apiUrl: string): VerifyGitHub {
  const base = apiUrl.replace(/\/+$/, '');
  return async (token) => {
    try {
      const response = await fetch(`${base}/user`, {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'user-agent': 'coedit-relay',
        },
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      });
      if (!response.ok) {
        return null;
      }
      const user = userSchema.safeParse(await response.json());
      if (!user.success) {
        return null;
      }
      const account = githubAccountSchema.safeParse({
        login: user.data.login,
        avatarUrl: user.data.avatar_url,
      });
      return account.success ? account.data : null;
    } catch {
      return null;
    }
  };
}
