import { GITHUB_API_URL, type HttpFetch } from '@coedit/core';
import { z } from 'zod';
import { escapeInline, lineLabel, type ExportedThread } from '../comments/commentExport.js';

export const MAX_PULL_FILE_PAGES = 30;
const PER_PAGE = 100;

export interface GitHubRepo {
  readonly owner: string;
  readonly repo: string;
}

const REMOTE_PATTERNS: readonly RegExp[] = [
  /^https:\/\/(?:[^@/]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
  /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i,
  /^ssh:\/\/git@github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
];

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

export function parseGitHubRemote(url: string): GitHubRepo | null {
  for (const pattern of REMOTE_PATTERNS) {
    const match = pattern.exec(url.trim());
    const owner = match?.[1];
    const repo = match?.[2];
    if (owner !== undefined && repo !== undefined && NAME.test(owner) && NAME.test(repo)) {
      return { owner, repo };
    }
  }
  return null;
}

export function commentableLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let next = 0;
  for (const line of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk?.[1] !== undefined) {
      next = Number(hunk[1]);
      continue;
    }
    if (next === 0 || line.startsWith('-') || line.startsWith('\\')) {
      continue;
    }
    lines.add(next);
    next += 1;
  }
  return lines;
}

export interface ReviewComment {
  readonly path: string;
  readonly line: number;
  readonly side: 'RIGHT';
  readonly body: string;
  readonly start_line?: number;
  readonly start_side?: 'RIGHT';
}

export interface PullReviewDraft {
  readonly body: string;
  readonly comments: readonly ReviewComment[];
  readonly inline: number;
  readonly summary: number;
}

function threadBody(thread: ExportedThread): string {
  return thread.comments
    .map((comment) => `**${escapeInline(comment.name)}**: ${comment.body}`)
    .join('\n\n');
}

export function repoPath(prefix: string, path: string): string {
  return prefix === '' ? path : `${prefix}/${path}`;
}

export function draftReview(
  threads: readonly ExportedThread[],
  prefix: string,
  commentable: ReadonlyMap<string, ReadonlySet<number>>,
  sessionLabel: string,
): PullReviewDraft {
  const comments: ReviewComment[] = [];
  const elsewhere: string[] = [];
  for (const thread of threads) {
    const path = repoPath(prefix, thread.path);
    const lines = commentable.get(path);
    const end = thread.endLine;
    const start = thread.startLine;
    if (lines === undefined || end === null || start === null || !lines.has(end)) {
      elsewhere.push(`### \`${path}\`, ${lineLabel(thread)}\n\n${threadBody(thread)}`);
      continue;
    }
    const spansLines = start < end && lines.has(start);
    comments.push({
      path,
      line: end,
      side: 'RIGHT',
      body: threadBody(thread),
      ...(spansLines ? { start_line: start, start_side: 'RIGHT' as const } : {}),
    });
  }
  const header = `Review comments from the CoEdit session “${sessionLabel}”.`;
  const body =
    elsewhere.length === 0
      ? header
      : `${header}\n\nThese comments are on lines this pull request does not change:\n\n${elsewhere.join('\n\n')}`;
  return { body, comments, inline: comments.length, summary: elsewhere.length };
}

const pullSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  html_url: z.string(),
});
const pullFileSchema = z.object({ filename: z.string(), patch: z.string().optional() });
const reviewSchema = z.object({ html_url: z.string() });

export type PullRequest = z.infer<typeof pullSchema>;

export class GitHubReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubReviewError';
  }
}

export class GitHubReviews {
  constructor(
    private readonly fetch: HttpFetch,
    private readonly token: string,
    private readonly apiUrl = GITHUB_API_URL,
  ) {}

  async openPull(repo: GitHubRepo, branch: string): Promise<PullRequest | null> {
    const head = encodeURIComponent(`${repo.owner}:${branch}`);
    const pulls = await this.get(
      `${this.base(repo)}/pulls?state=open&head=${head}&per_page=1`,
      z.array(pullSchema),
    );
    return pulls[0] ?? null;
  }

  async changedLines(repo: GitHubRepo, pull: number): Promise<Map<string, Set<number>>> {
    const files = new Map<string, Set<number>>();
    for (let page = 1; page <= MAX_PULL_FILE_PAGES; page += 1) {
      const batch = await this.get(
        `${this.base(repo)}/pulls/${String(pull)}/files?per_page=${String(PER_PAGE)}&page=${String(page)}`,
        z.array(pullFileSchema),
      );
      for (const file of batch) {
        files.set(file.filename, commentableLines(file.patch ?? ''));
      }
      if (batch.length < PER_PAGE) {
        break;
      }
    }
    return files;
  }

  async postReview(repo: GitHubRepo, pull: number, draft: PullReviewDraft): Promise<string> {
    const response = await this.fetch(`${this.base(repo)}/pulls/${String(pull)}/reviews`, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'COMMENT', body: draft.body, comments: draft.comments }),
    });
    return (await this.parse(response.status, response.json(), reviewSchema)).html_url;
  }

  private base(repo: GitHubRepo): string {
    return `${this.apiUrl}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
  }

  private headers(): Record<string, string> {
    return {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'CoEdit',
    };
  }

  private async get<T>(url: string, schema: z.ZodType<T>): Promise<T> {
    const response = await this.fetch(url, { method: 'GET', headers: this.headers() });
    return this.parse(response.status, response.json(), schema);
  }

  private async parse<T>(status: number, json: Promise<unknown>, schema: z.ZodType<T>): Promise<T> {
    const body = await json.catch(() => null);
    if (status === 401 || status === 403) {
      throw new GitHubReviewError(
        'GitHub refused the request. Check that your GitHub account can access this repository.',
      );
    }
    if (status === 404) {
      throw new GitHubReviewError('GitHub could not find this repository or pull request.');
    }
    if (status === 422) {
      throw new GitHubReviewError(
        'GitHub rejected the review. The comment lines may no longer match the pull request; push your changes and try again.',
      );
    }
    const parsed = schema.safeParse(body);
    if (status < 200 || status >= 300 || !parsed.success) {
      throw new GitHubReviewError(
        `GitHub answered with an unexpected response (${String(status)}).`,
      );
    }
    return parsed.data;
  }
}
