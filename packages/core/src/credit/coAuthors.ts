import { z } from 'zod';
import type { HttpFetch } from '../relayApi.js';
import type { Contributor } from './attribution.js';
import { isCreditEmail } from './credits.js';

export const GITHUB_API_URL = 'https://api.github.com';

export interface CoAuthor {
  readonly name: string;
  readonly email: string;
}

export interface GitHubUser {
  readonly id: number;
  readonly login: string;
  readonly email: string | null;
}

export interface TrailerState {
  readonly managed: ReadonlySet<string>;
  readonly dismissed: ReadonlySet<string>;
}

export interface TrailerResult extends TrailerState {
  readonly message: string;
}

const githubUserSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/),
  email: z.string().nullable().optional(),
});

const TRAILER = /^co-authored-by:\s*(.*?)\s*<([^<>]+)>\s*$/i;
const ANY_TRAILER = /^[A-Za-z][A-Za-z0-9-]*:\s/;

export function noreplyEmail(user: Pick<GitHubUser, 'id' | 'login'>): string {
  return `${String(user.id)}+${user.login}@users.noreply.github.com`;
}

export function resolveCreditEmail(
  contributor: Contributor,
  github: GitHubUser | null,
): string | null {
  if (contributor.email !== null && isCreditEmail(contributor.email)) {
    return contributor.email;
  }
  if (github === null || contributor.githubLogin?.toLowerCase() !== github.login.toLowerCase()) {
    return null;
  }
  if (github.email !== null && isCreditEmail(github.email)) {
    return github.email;
  }
  return noreplyEmail(github);
}

export async function lookupGitHubUser(
  fetch: HttpFetch,
  login: string,
  apiUrl = GITHUB_API_URL,
): Promise<GitHubUser | null> {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(login)) {
    return null;
  }
  try {
    const response = await fetch(`${apiUrl}/users/${login}`, {
      method: 'GET',
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'CoEdit' },
    });
    if (response.status !== 200) {
      return null;
    }
    const parsed = githubUserSchema.safeParse(await response.json());
    return parsed.success
      ? { id: parsed.data.id, login: parsed.data.login, email: parsed.data.email ?? null }
      : null;
  } catch {
    return null;
  }
}

function cleanName(name: string): string {
  const cleaned = name
    .replace(/[<>\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length === 0 ? 'Collaborator' : cleaned;
}

export function trailerFor(author: CoAuthor): string {
  return `Co-authored-by: ${cleanName(author.name)} <${author.email}>`;
}

function emailOf(line: string): string | null {
  const match = TRAILER.exec(line.trim());
  return match?.[2]?.trim().toLowerCase() ?? null;
}

export function applyCoAuthors(
  message: string,
  desired: readonly CoAuthor[],
  state: TrailerState,
): TrailerResult {
  const wanted = new Map<string, CoAuthor>();
  for (const author of desired) {
    const email = author.email.trim().toLowerCase();
    if (!wanted.has(email)) {
      wanted.set(email, author);
    }
  }
  const lines = message.split('\n');
  const present = new Set(lines.map((line) => line.trim()));
  const dismissed = new Set(state.dismissed);
  for (const line of state.managed) {
    const email = emailOf(line);
    if (!present.has(line) && email !== null) {
      dismissed.add(email);
    }
  }
  const kept = lines.filter((line) => {
    const trimmed = line.trim();
    if (!state.managed.has(trimmed)) {
      return true;
    }
    const email = emailOf(trimmed);
    return email !== null && wanted.has(email);
  });
  const existing = new Set(kept.flatMap((line) => emailOf(line) ?? []));
  const additions = [...wanted]
    .filter(([email]) => !existing.has(email) && !dismissed.has(email))
    .map(([, author]) => trailerFor(author));
  const managed = new Set(
    [...state.managed].filter((line) => kept.some((candidate) => candidate.trim() === line)),
  );
  for (const line of additions) {
    managed.add(line);
  }
  if (additions.length === 0 && kept.length === lines.length) {
    return { message, managed, dismissed };
  }
  while (kept.length > 0 && (kept[kept.length - 1] ?? '').trim() === '') {
    kept.pop();
  }
  if (additions.length === 0) {
    return { message: kept.join('\n'), managed, dismissed };
  }
  return { message: [...kept, ...separatorFor(kept), ...additions].join('\n'), managed, dismissed };
}

function separatorFor(kept: readonly string[]): string[] {
  if (kept.length === 0) {
    return ['', ''];
  }
  const last = kept[kept.length - 1]?.trim() ?? '';
  const hasBody = kept.slice(0, -1).some((line) => line.trim() === '');
  return hasBody && ANY_TRAILER.test(last) ? [] : [''];
}
