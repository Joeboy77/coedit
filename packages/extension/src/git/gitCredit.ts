import {
  AttributionLedger,
  applyCoAuthors,
  lookupGitHubUser,
  resolveCreditEmail,
  type CoAuthor,
  type Contributor,
  type GitHubUser,
  type HttpFetch,
  type TrailerState,
} from '@coedit/core';
import * as vscode from 'vscode';
import type { Logger } from '../log/redactingLog.js';
import type { Authorship } from '../session/session.js';
import { fileKey } from './fileKeys.js';
import { loadGitApi, type GitApi, type GitRepository } from './gitApi.js';

export const LEDGER_SAVE_DELAY_MS = 1_000;

export interface LedgerStore {
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
}

export interface GitCreditOptions {
  readonly store: LedgerStore;
  readonly fetch: HttpFetch;
  readonly log: Logger;
  readonly git?: () => Promise<GitApi | null>;
}

interface RepositoryWatch {
  queue: Promise<void>;
  head: string | undefined;
  staged: ReadonlySet<string>;
  trailers: TrailerState;
  readonly subscription: vscode.Disposable;
}

function autoCoAuthors(): boolean {
  return vscode.workspace.getConfiguration('coedit').get<boolean>('autoCoAuthors', false);
}

export function fileLedgerStore(base: vscode.Uri): LedgerStore {
  const uri = vscode.Uri.joinPath(base, 'attribution.json');
  return {
    read: async () =>
      vscode.workspace.fs.readFile(uri).then(
        (bytes) => new TextDecoder().decode(bytes),
        () => null,
      ),
    write: async (text) => {
      await vscode.workspace.fs.createDirectory(base);
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
    },
  };
}

export class GitCredit implements Authorship, vscode.Disposable {
  private ledger = new AttributionLedger();
  private readonly watches = new Map<GitRepository, RepositoryWatch>();
  private readonly github = new Map<string, Promise<GitHubUser | null>>();
  private readonly hinted = new Set<string>();
  private readonly disposables: vscode.Disposable[] = [];
  private stopSaving: () => void = () => undefined;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private api: GitApi | null = null;
  private disposed = false;

  constructor(private readonly options: GitCreditOptions) {}

  get gitApi(): GitApi | null {
    return this.api;
  }

  async start(): Promise<void> {
    const saved = await this.options.store.read().catch(() => null);
    this.useLedger(saved === null ? new AttributionLedger() : AttributionLedger.parse(saved));
    this.api = await (this.options.git ?? loadGitApi)();
    const { api } = this;
    if (api === null || this.disposed) {
      return;
    }
    for (const repository of api.repositories) {
      this.watch(repository);
    }
    this.disposables.push(
      api.onDidOpenRepository((repository) => {
        this.watch(repository);
      }),
      api.onDidCloseRepository((repository) => {
        this.unwatch(repository);
      }),
    );
  }

  async record(file: vscode.Uri, people: readonly Contributor[]): Promise<void> {
    if (people.length === 0) {
      return;
    }
    const key = await fileKey(file);
    for (const person of people) {
      this.ledger.remember(person);
    }
    this.ledger.record(
      key,
      people.map((person) => person.userId),
    );
  }

  async contributorsOf(files: readonly vscode.Uri[]): Promise<Contributor[]> {
    return this.ledger.contributorsOf(await Promise.all(files.map((file) => fileKey(file))));
  }

  async refresh(repository: GitRepository, force = false): Promise<void> {
    const watch = this.watches.get(repository);
    if (watch === undefined) {
      return;
    }
    const run = watch.queue.then(() => this.refreshNow(repository, watch, force));
    watch.queue = run.catch(() => undefined);
    await run;
  }

  private async refreshNow(
    repository: GitRepository,
    watch: RepositoryWatch,
    force: boolean,
  ): Promise<void> {
    const head = repository.state.HEAD?.commit;
    if (head !== watch.head) {
      const previous = watch.head;
      watch.head = head;
      if (previous !== undefined && head !== undefined) {
        await this.committed(repository, watch, previous, head);
      }
    }
    watch.staged = new Set(
      await Promise.all(repository.state.indexChanges.map((change) => fileKey(change.uri))),
    );
    if (force || autoCoAuthors()) {
      await this.updateMessage(repository, watch);
    }
  }

  async commitWithCoAuthors(): Promise<void> {
    const repository = await this.pickRepository();
    if (repository === null) {
      return;
    }
    await this.refresh(repository, true);
    await vscode.commands.executeCommand('workbench.view.scm');
    await vscode.commands.executeCommand('git.commit');
  }

  dispose(): void {
    this.disposed = true;
    for (const repository of [...this.watches.keys()]) {
      this.unwatch(repository);
    }
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.stopSaving();
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      void this.save();
    }
  }

  private useLedger(ledger: AttributionLedger): void {
    this.stopSaving();
    this.ledger = ledger;
    this.stopSaving = ledger.onChange.on(() => {
      this.scheduleSave();
      for (const repository of this.watches.keys()) {
        void this.refresh(repository).catch(() => undefined);
      }
    });
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, LEDGER_SAVE_DELAY_MS);
  }

  private async save(): Promise<void> {
    await this.options.store.write(this.ledger.serialize()).catch(() => {
      this.options.log.warn('Could not save who changed which files.');
    });
  }

  private watch(repository: GitRepository): void {
    if (this.watches.has(repository)) {
      return;
    }
    this.watches.set(repository, {
      queue: Promise.resolve(),
      head: repository.state.HEAD?.commit,
      staged: new Set(),
      trailers: { managed: new Set(), dismissed: new Set() },
      subscription: repository.state.onDidChange(() => {
        void this.refresh(repository).catch(() => undefined);
      }),
    });
    void this.refresh(repository).catch(() => undefined);
  }

  private unwatch(repository: GitRepository): void {
    this.watches.get(repository)?.subscription.dispose();
    this.watches.delete(repository);
  }

  private async committed(
    repository: GitRepository,
    watch: RepositoryWatch,
    previous: string,
    head: string,
  ): Promise<void> {
    const commit = await repository.getCommit(head).catch(() => null);
    if (commit?.parents.includes(previous) !== true) {
      return;
    }
    const changes = await repository.diffBetween(previous, head).catch(() => []);
    const files = new Set(watch.staged);
    for (const key of await Promise.all(changes.map((change) => fileKey(change.uri)))) {
      files.add(key);
    }
    this.ledger.clear(files);
    watch.trailers = { managed: new Set(), dismissed: new Set() };
  }

  private async updateMessage(repository: GitRepository, watch: RepositoryWatch): Promise<void> {
    const people = this.ledger.contributorsOf(watch.staged);
    const authors: CoAuthor[] = [];
    for (const person of people) {
      const email = await this.emailOf(person);
      if (email === null) {
        this.hint(person);
      } else {
        authors.push({ name: person.name, email });
      }
    }
    const current = repository.inputBox.value;
    const result = applyCoAuthors(current, authors, watch.trailers);
    watch.trailers = result;
    if (result.message !== current) {
      repository.inputBox.value = result.message;
    }
  }

  private async emailOf(person: Contributor): Promise<string | null> {
    const direct = resolveCreditEmail(person, null);
    if (direct !== null || person.githubLogin === null) {
      return direct;
    }
    const login = person.githubLogin.toLowerCase();
    let lookup = this.github.get(login);
    if (lookup === undefined) {
      lookup = lookupGitHubUser(this.options.fetch, person.githubLogin);
      this.github.set(login, lookup);
    }
    return resolveCreditEmail(person, await lookup);
  }

  private async pickRepository(): Promise<GitRepository | null> {
    const repositories = [...this.watches.keys()];
    if (repositories.length <= 1) {
      if (repositories[0] === undefined) {
        void vscode.window.showInformationMessage(
          'Open a Git repository to commit with co-authors.',
        );
        return null;
      }
      return repositories[0];
    }
    const picked = await vscode.window.showQuickPick(
      repositories.map((repository) => ({
        label: repository.rootUri.path.split('/').pop() ?? repository.rootUri.fsPath,
        description: repository.rootUri.fsPath,
        repository,
      })),
      { placeHolder: 'Choose the repository to commit to' },
    );
    return picked?.repository ?? null;
  }

  private hint(person: Contributor): void {
    if (this.hinted.has(person.userId)) {
      return;
    }
    this.hinted.add(person.userId);
    void vscode.window.showInformationMessage(
      `CoEdit cannot credit ${person.name} in Git because CoEdit has no email for them. They can add one with "CoEdit: Edit Profile" or by linking GitHub.`,
    );
  }
}
