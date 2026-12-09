import type { HttpRequest } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import type { ExportedThread } from '../../src/comments/commentExport.js';
import {
  commentableLines,
  draftReview,
  GitHubReviewError,
  GitHubReviews,
  MAX_PULL_FILE_PAGES,
  parseGitHubRemote,
  repoPath,
} from '../../src/review/pullReview.js';

const REPO = { owner: 'Joeboy77', repo: 'coedit' };

function thread(
  path: string,
  startLine: number | null,
  endLine: number | null,
  body = 'Fix this',
): ExportedThread {
  return {
    threadId: `${path}${String(startLine)}`,
    path,
    startLine,
    endLine,
    comments: [{ id: 'c1', userId: 'u1', name: 'Ama_K', body, createdAt: 0 }],
  };
}

describe('GitHub remotes', () => {
  it.each([
    ['https://github.com/Joeboy77/coedit.git', REPO],
    ['https://github.com/Joeboy77/coedit', REPO],
    ['https://token@github.com/Joeboy77/coedit/', REPO],
    ['git@github.com:Joeboy77/coedit.git', REPO],
    ['ssh://git@github.com:22/Joeboy77/coedit.git', REPO],
    ['https://gitlab.com/Joeboy77/coedit.git', null],
    ['https://github.com/Joeboy77', null],
    ['https://github.com/Joe boy/coedit', null],
  ])('read %s', (url, expected) => {
    expect(parseGitHubRemote(url)).toEqual(expected);
  });
});

describe('pull request lines', () => {
  it('collect the new-side lines each hunk shows', () => {
    const patch = [
      '@@ -1,3 +1,4 @@',
      ' keep',
      '-old',
      '+new',
      '+added',
      ' tail',
      '\\ No newline at end of file',
      '@@ -20,2 +21,2 @@ function x() {',
      ' a',
      '+b',
    ].join('\n');
    expect([...commentableLines(patch)].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 21, 22]);
    expect(commentableLines('').size).toBe(0);
    expect(commentableLines('Binary files differ').size).toBe(0);
  });

  it('put threads on changed lines and the rest in the summary', () => {
    const commentable = new Map([['app/src/a.ts', new Set([2, 3, 4])]]);
    const draft = draftReview(
      [
        thread('src/a.ts', 3, 3),
        thread('src/a.ts', 2, 4),
        thread('src/a.ts', 1, 3),
        thread('src/a.ts', 9, 9),
        thread('src/b.ts', 1, 1),
        thread('src/c.bin', null, null),
      ],
      'app',
      commentable,
      'demo',
    );
    expect(draft.inline).toBe(3);
    expect(draft.summary).toBe(3);
    expect(draft.comments).toEqual([
      { path: 'app/src/a.ts', line: 3, side: 'RIGHT', body: '**Ama\\_K**: Fix this' },
      {
        path: 'app/src/a.ts',
        line: 4,
        side: 'RIGHT',
        body: '**Ama\\_K**: Fix this',
        start_line: 2,
        start_side: 'RIGHT',
      },
      { path: 'app/src/a.ts', line: 3, side: 'RIGHT', body: '**Ama\\_K**: Fix this' },
    ]);
    expect(draft.body).toContain('“demo”');
    expect(draft.body).toContain('### `app/src/a.ts`, line 9');
    expect(draft.body).toContain('### `app/src/c.bin`, line unknown');
    const clean = draftReview(
      [thread('a.ts', 1, 1)],
      '',
      new Map([['a.ts', new Set([1])]]),
      'demo',
    );
    expect(clean.body).not.toContain('do not change');
    expect(repoPath('', 'a.ts')).toBe('a.ts');
  });
});

interface Call {
  readonly url: string;
  readonly request: HttpRequest;
}

function fakeGitHub(answers: ((call: Call) => { status: number; body: unknown })[]) {
  const calls: Call[] = [];
  const fetch = (url: string, request: HttpRequest) => {
    const call = { url, request };
    calls.push(call);
    const answer = answers.shift();
    if (answer === undefined) {
      throw new Error(`Unexpected call ${url}`);
    }
    const { status, body } = answer(call);
    return Promise.resolve({
      status,
      json: () => (body instanceof Error ? Promise.reject(body) : Promise.resolve(body)),
    });
  };
  return { calls, github: new GitHubReviews(fetch, 'tok', 'https://api.test') };
}

describe('GitHub reviews', () => {
  it('find the open pull request, read its files and post a review', async () => {
    const pageOne = Array.from({ length: 100 }, (_, index) => ({
      filename: `f${String(index)}.ts`,
      patch: '@@ -0,0 +1 @@\n+x',
    }));
    const { calls, github } = fakeGitHub([
      () => ({
        status: 200,
        body: [{ number: 7, title: 'Login', html_url: 'https://github.com/p/7' }],
      }),
      () => ({ status: 200, body: pageOne }),
      () => ({ status: 200, body: [{ filename: 'last.bin' }] }),
      () => ({ status: 200, body: { html_url: 'https://github.com/p/7#review' } }),
    ]);
    const pull = await github.openPull(REPO, 'feature/x');
    expect(pull?.number).toBe(7);
    expect(calls[0]?.url).toBe(
      'https://api.test/repos/Joeboy77/coedit/pulls?state=open&head=Joeboy77%3Afeature%2Fx&per_page=1',
    );
    expect(calls[0]?.request.headers['Authorization']).toBe('Bearer tok');
    const lines = await github.changedLines(REPO, 7);
    expect(lines.size).toBe(101);
    expect(lines.get('last.bin')?.size).toBe(0);
    const draft = draftReview([thread('f1.ts', 1, 1)], '', lines, 'demo');
    await expect(github.postReview(REPO, 7, draft)).resolves.toBe('https://github.com/p/7#review');
    const posted = JSON.parse(calls[3]?.request.body ?? '{}') as {
      event: string;
      comments: unknown[];
    };
    expect(posted.event).toBe('COMMENT');
    expect(posted.comments).toHaveLength(1);
  });

  it('stop reading files after the page limit and report no pull request', async () => {
    const full = Array.from({ length: 100 }, (_, index) => ({
      filename: `f${String(index)}`,
      patch: '',
    }));
    const { calls, github } = fakeGitHub([
      ...Array.from({ length: MAX_PULL_FILE_PAGES }, () => () => ({ status: 200, body: full })),
      () => ({ status: 200, body: [] }),
    ]);
    await github.changedLines(REPO, 1);
    expect(calls).toHaveLength(MAX_PULL_FILE_PAGES);
    await expect(github.openPull(REPO, 'main')).resolves.toBeNull();
  });

  it.each([
    [401, /refused/],
    [403, /refused/],
    [404, /could not find/],
    [422, /rejected the review/],
    [500, /unexpected response \(500\)/],
    [200, /unexpected response \(200\)/],
  ])('explain a %i answer', async (status, message) => {
    const { github } = fakeGitHub([
      () => ({ status, body: status === 200 ? { nope: 1 } : new Error('not json') }),
    ]);
    const error = await github.openPull(REPO, 'main').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubReviewError);
    expect((error as Error).message).toMatch(message);
  });
});
