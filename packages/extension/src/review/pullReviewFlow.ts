import type { HttpFetch } from '@coedit/core';
import * as vscode from 'vscode';
import { sessionThreads } from '../comments/exportFlow.js';
import { loadGitApi, type GitApi, type GitRepository } from '../git/gitApi.js';
import { IGNORE_PATH_CASE } from '../host/hostFiles.js';
import { pathBelow } from '../host/rootPaths.js';
import type { HostSession } from '../session/hostSession.js';
import type { Session } from '../session/session.js';
import type { SessionManager } from '../session/sessionManager.js';
import { repositoryFor } from './gitChanges.js';
import { draftReview, GitHubReviews, parseGitHubRemote, type GitHubRepo } from './pullReview.js';

export const GITHUB_REVIEW_SCOPES = ['repo'];

export interface PullReviewDependencies {
  readonly fetch: HttpFetch;
  readonly git?: () => Promise<GitApi | null>;
  readonly token?: () => Promise<string>;
  readonly confirm?: (message: string) => Promise<boolean>;
}

function isHost(session: Session | null): session is HostSession {
  return session?.role === 'host';
}

function remoteRepo(repository: GitRepository): GitHubRepo | null {
  const remotes = [...repository.state.remotes].sort((left, right) =>
    left.name === 'origin' ? -1 : right.name === 'origin' ? 1 : 0,
  );
  for (const remote of remotes) {
    const parsed = parseGitHubRemote(remote.fetchUrl ?? remote.pushUrl ?? '');
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

async function githubToken(): Promise<string> {
  const session = await vscode.authentication.getSession('github', GITHUB_REVIEW_SCOPES, {
    createIfNone: true,
  });
  return session.accessToken;
}

async function confirmPost(message: string): Promise<boolean> {
  const post = 'Post Review';
  return (await vscode.window.showInformationMessage(message, { modal: true }, post)) === post;
}

export async function postPullReview(
  sessions: SessionManager,
  dependencies: PullReviewDependencies,
): Promise<string | null> {
  const session = sessions.current;
  if (!isHost(session)) {
    throw new Error('Only the host can post the session’s comments to a pull request.');
  }
  const root = session.files.scope.root;
  const repository = await repositoryFor(await (dependencies.git ?? loadGitApi)(), root);
  if (repository === null) {
    throw new Error('The shared files are not in a Git repository.');
  }
  await repository.status();
  const repo = remoteRepo(repository);
  if (repo === null) {
    throw new Error('This repository has no GitHub remote.');
  }
  const branch = repository.state.HEAD?.name;
  if (branch === undefined) {
    throw new Error('Check out a branch to find its pull request.');
  }
  const threads = await sessionThreads(session);
  if (threads.length === 0) {
    void vscode.window.showInformationMessage('There are no open comment threads to post.');
    return null;
  }
  const github = new GitHubReviews(dependencies.fetch, await (dependencies.token ?? githubToken)());
  const pull = await github.openPull(repo, branch);
  if (pull === null) {
    throw new Error(`There is no open pull request for ${branch} on ${repo.owner}/${repo.repo}.`);
  }
  const prefix = pathBelow(repository.rootUri.path, root.path, IGNORE_PATH_CASE) ?? '';
  const draft = draftReview(
    threads,
    prefix,
    await github.changedLines(repo, pull.number),
    session.label,
  );
  const confirmed = await (dependencies.confirm ?? confirmPost)(
    `Post ${String(threads.length)} comment thread${threads.length === 1 ? '' : 's'} to pull request #${String(pull.number)} “${pull.title}” as a review from your GitHub account? ${String(draft.inline)} go on their lines and ${String(draft.summary)} in the review summary. Line numbers come from your working copy, so push your changes first if they differ from the pull request.`,
  );
  if (!confirmed) {
    return null;
  }
  const url = await github.postReview(repo, pull.number, draft);
  const open = 'Open on GitHub';
  void vscode.window.showInformationMessage('Review posted.', open).then((choice) => {
    if (choice === open) {
      void vscode.env.openExternal(vscode.Uri.parse(url));
    }
  });
  return url;
}
