import * as vscode from 'vscode';
import { refusalText, SignInRefusedError } from '../net/signInText.js';

export const GITHUB_LINKED_KEY = 'coedit.githubLinked';
export const GITHUB_SCOPES = ['read:user'];
export const GITHUB_LINK_SCOPES = ['read:user', 'user:email'];

export function wantedScopes(scopes: readonly string[]): string[] {
  return [...new Set([...GITHUB_LINK_SCOPES, ...scopes])].sort();
}

export class GitHubLink {
  constructor(private readonly state: vscode.Memento) {}

  get linked(): boolean {
    return this.state.get<boolean>(GITHUB_LINKED_KEY, false);
  }

  async link(): Promise<string> {
    const session = await vscode.authentication.getSession('github', GITHUB_LINK_SCOPES, {
      createIfNone: true,
    });
    await this.state.update(GITHUB_LINKED_KEY, true);
    return session.account.label;
  }

  async unlink(): Promise<void> {
    await this.state.update(GITHUB_LINKED_KEY, false);
  }

  async token(scopes: readonly string[] = [], required = false): Promise<string | undefined> {
    const wanted = wantedScopes(scopes);
    if (required) {
      return this.requiredToken(wanted);
    }
    if (!this.linked) {
      return undefined;
    }
    const session =
      (await vscode.authentication.getSession('github', wanted, { silent: true })) ??
      (await vscode.authentication.getSession('github', GITHUB_SCOPES, { silent: true }));
    return session?.accessToken;
  }

  private async requiredToken(wanted: readonly string[]): Promise<string> {
    try {
      const session = await vscode.authentication.getSession('github', wanted, {
        createIfNone: { detail: 'This CoEdit server only lets in people with a GitHub account.' },
      });
      await this.state.update(GITHUB_LINKED_KEY, true);
      return session.accessToken;
    } catch {
      throw new SignInRefusedError('github_required', refusalText('github_required') ?? '');
    }
  }
}
