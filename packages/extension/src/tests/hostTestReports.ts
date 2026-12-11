import {
  MAX_REPORT_BYTES,
  parseJunit,
  summarise,
  type HostTestResults,
  type TestCase,
} from '@coedit/core';
import * as vscode from 'vscode';
import type { Logger } from '../log/redactingLog.js';
import {
  DEFAULT_REPORT_PATTERNS,
  matchSharedPath,
  relativeTo,
  rootPrefixPattern,
} from './reportPaths.js';

export const REPORT_DELAY_MS = 400;
export const MAX_REPORTS = 200;
export const REPORT_SCAN_MS = 5_000;

export interface HostTestReportsOptions {
  readonly root: vscode.Uri;
  readonly results: HostTestResults;
  readonly sharedTexts: () => ReadonlyMap<string, string>;
  readonly readMask: () => Promise<(text: string) => string>;
  readonly log: Logger;
  readonly enabled?: () => boolean;
  readonly patterns?: () => readonly string[];
  readonly delayMs?: number;
  readonly scanMs?: number;
}

interface Report {
  readonly cases: readonly TestCase[];
  readonly at: number;
}

export class HostTestReports implements vscode.Disposable {
  private readonly reports = new Map<string, Report>();
  private readonly pending = new Set<string>();
  private readonly removed = new Set<string>();
  private readonly seen = new Map<string, number>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private watchers: vscode.Disposable[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly scanTimer: ReturnType<typeof setInterval>;
  private scanning = false;
  private work: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: HostTestReportsOptions) {
    this.watch();
    this.scanTimer = setInterval(() => {
      void this.scan();
    }, options.scanMs ?? REPORT_SCAN_MS);
    this.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('coedit.testReports')) {
          this.watch();
        }
        if (event.affectsConfiguration('coedit.shareTestResults') && !this.isEnabled()) {
          this.reports.clear();
          options.results.publish(null);
        }
      }),
    );
  }

  whenIdle(): Promise<void> {
    return this.work;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    clearInterval(this.scanTimer);
    if (this.timer !== null) {
      clearTimeout(this.timer);
    }
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
  }

  private isEnabled(): boolean {
    return this.options.enabled?.() ?? true;
  }

  private patterns(): readonly string[] {
    return this.options.patterns?.() ?? DEFAULT_REPORT_PATTERNS;
  }

  private async scan(): Promise<void> {
    if (this.scanning || this.disposed || !this.isEnabled()) {
      return;
    }
    this.scanning = true;
    try {
      const patterns = this.patterns();
      if (patterns.length === 0) {
        return;
      }
      const glob = patterns.length === 1 ? (patterns[0] ?? '') : `{${patterns.join(',')}}`;
      const found = await vscode.workspace.findFiles(
        new vscode.RelativePattern(this.options.root, glob),
        '**/node_modules/**',
        MAX_REPORTS,
      );
      const present = new Set<string>();
      for (const uri of found) {
        const key = uri.toString();
        present.add(key);
        const mtime = await this.mtimeOf(uri);
        if (mtime !== null && this.seen.get(key) !== mtime) {
          this.seen.set(key, mtime);
          this.schedule(uri, false);
        }
      }
      if (found.length >= MAX_REPORTS) {
        return;
      }
      for (const key of [...this.seen.keys()]) {
        if (!present.has(key)) {
          this.schedule(vscode.Uri.parse(key), true);
        }
      }
    } catch {
      this.options.log.warn('Could not look for test reports.');
    } finally {
      this.scanning = false;
    }
  }

  private async mtimeOf(uri: vscode.Uri): Promise<number | null> {
    try {
      return (await vscode.workspace.fs.stat(uri)).mtime;
    } catch {
      return null;
    }
  }

  private watch(): void {
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
    this.watchers = [];
    for (const pattern of this.patterns()) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(this.options.root, pattern),
      );
      this.watchers.push(
        watcher,
        watcher.onDidCreate((uri) => {
          this.schedule(uri, false);
        }),
        watcher.onDidChange((uri) => {
          this.schedule(uri, false);
        }),
        watcher.onDidDelete((uri) => {
          this.schedule(uri, true);
        }),
      );
    }
  }

  private schedule(uri: vscode.Uri, deleted: boolean): void {
    if (this.disposed || !this.isEnabled() || uri.path.includes('/node_modules/')) {
      return;
    }
    const key = uri.toString();
    if (deleted) {
      this.pending.delete(key);
      this.removed.add(key);
    } else {
      this.removed.delete(key);
      this.pending.add(key);
    }
    if (this.timer !== null) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.work = this.work
        .then(() => this.process())
        .catch(() => {
          this.options.log.warn('Could not read a test report.');
        });
    }, this.options.delayMs ?? REPORT_DELAY_MS);
  }

  private async process(): Promise<void> {
    let changed = false;
    for (const key of this.removed) {
      this.seen.delete(key);
      changed = this.reports.delete(key) || changed;
    }
    this.removed.clear();
    const keys = [...this.pending];
    this.pending.clear();
    for (const key of keys) {
      const report = await this.read(vscode.Uri.parse(key));
      if (report === null) {
        continue;
      }
      this.seen.set(key, report.at);
      this.reports.delete(key);
      this.reports.set(key, report);
      changed = true;
    }
    while (this.reports.size > MAX_REPORTS) {
      const oldest = this.reports.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.reports.delete(oldest);
    }
    if (changed && !this.disposed && this.isEnabled()) {
      await this.publish();
    }
  }

  private async read(uri: vscode.Uri): Promise<Report | null> {
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.type !== vscode.FileType.File || stat.size > MAX_REPORT_BYTES) {
        return null;
      }
      const cases = parseJunit(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
      return cases === null ? null : { cases, at: stat.mtime };
    } catch {
      return null;
    }
  }

  private async publish(): Promise<void> {
    const mask = await this.options.readMask().catch(() => (text: string) => text);
    const reports = [...this.reports.values()];
    if (reports.length === 0) {
      this.options.results.publish(null);
      return;
    }
    const ignoreCase = process.platform === 'win32';
    const root = this.options.root.fsPath;
    const texts = this.options.sharedTexts();
    const shared = [...texts.keys()];
    const rootPattern = rootPrefixPattern(root, ignoreCase);
    this.options.results.publish(
      summarise(
        reports.flatMap((report) => report.cases),
        {
          at: Math.max(...reports.map((report) => report.at)),
          reports: reports.length,
          resolve: (path) => {
            const relative = relativeTo(root, path, ignoreCase);
            const match = matchSharedPath(relative, shared, ignoreCase);
            return match === null ? null : (texts.get(match) ?? null);
          },
          clean: (text) => mask(text.replace(rootPattern, '')),
        },
      ),
    );
  }
}
