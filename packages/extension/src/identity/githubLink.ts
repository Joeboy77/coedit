import * as vscode from 'vscode';

export const GITHUB_LINKED_KEY = 'coedit.githubLinked';
export const GITHUB_SCOPES = ['read:user'];

export class GitHubLink {
  constructor(private readonly state: vscode.Memento) {}

  get linked(): boolean {
    return this.state.get<boolean>(GITHUB_LINKED_KEY, false);
  }

  async link(): Promise<string> {
    const session = await vscode.authentication.getSession('github', GITHUB_SCOPES, {
      createIfNone: true,
    });
    await this.state.update(GITHUB_LINKED_KEY, true);
    return session.account.label;
  }

  async unlink(): Promise<void> {
    await this.state.update(GITHUB_LINKED_KEY, false);
  }

  async token(): Promise<string | undefined> {
    if (!this.linked) {
      return undefined;
    }
    const session = await vscode.authentication.getSession('github', GITHUB_SCOPES, {
      silent: true,
    });
    return session?.accessToken;
  }
}
