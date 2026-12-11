import { resultsText, type Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import type { Session } from '../session/session.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from '../ui/commandIds.js';
import { failureTitle, statusText } from './testsText.js';

export const TESTS_SOURCE = 'CoEdit tests';

export class SharedTests implements vscode.Disposable {
  private readonly diagnostics: vscode.DiagnosticCollection;
  private readonly status: vscode.StatusBarItem;
  private readonly disposables: { dispose(): unknown }[] = [];
  private readonly unsubscribeSessions: Unsubscribe;
  private stopSession: Unsubscribe | null = null;
  private bound: Session | null = null;

  constructor(private readonly sessions: SessionManager) {
    this.diagnostics = vscode.languages.createDiagnosticCollection('coedit-tests');
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 96);
    this.status.command = COMMAND_IDS.testsShowFailures;
    this.disposables.push(
      this.diagnostics,
      this.status,
      vscode.commands.registerCommand(COMMAND_IDS.testsShowFailures, () => this.showFailures()),
    );
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.bind(session);
    });
    this.bind(sessions.current);
  }

  diagnosticsFor(uri: vscode.Uri): readonly vscode.Diagnostic[] {
    return this.diagnostics.get(uri) ?? [];
  }

  dispose(): void {
    this.unsubscribeSessions();
    this.unbind();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private bind(session: Session | null): void {
    this.unbind();
    if (session === null) {
      return;
    }
    this.bound = session;
    const stops = [
      session.tests.onDidChange.on(() => {
        this.render();
      }),
      session.onDidChangeShared.on(() => {
        this.render();
      }),
    ];
    this.stopSession = () => {
      for (const stop of stops) {
        stop();
      }
    };
    this.render();
  }

  private unbind(): void {
    this.stopSession?.();
    this.stopSession = null;
    this.bound = null;
    this.diagnostics.clear();
    this.status.hide();
  }

  private render(): void {
    const results = this.bound?.tests.results() ?? null;
    this.diagnostics.clear();
    if (this.bound === null || results === null) {
      this.status.hide();
      return;
    }
    const session = this.bound;
    this.status.text = statusText(results);
    this.status.tooltip = `Test results the host shared (${String(results.reports)} report${results.reports === 1 ? '' : 's'}). Click to see failures.`;
    this.status.show();
    const byUri = new Map<string, { uri: vscode.Uri; items: vscode.Diagnostic[] }>();
    for (const failure of results.failures) {
      if (failure.fileId === null || failure.line === null) {
        continue;
      }
      const uri = session.texts.locate(failure.fileId);
      if (uri === null) {
        continue;
      }
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(failure.line, 0, failure.line, Number.MAX_SAFE_INTEGER),
        failureTitle(failure),
        vscode.DiagnosticSeverity.Error,
      );
      diagnostic.source = TESTS_SOURCE;
      const entry = byUri.get(uri.toString()) ?? { uri, items: [] };
      entry.items.push(diagnostic);
      byUri.set(uri.toString(), entry);
    }
    for (const { uri, items } of byUri.values()) {
      this.diagnostics.set(uri, items);
    }
  }

  private async showFailures(): Promise<void> {
    const session = this.bound;
    const results = session?.tests.results() ?? null;
    if (session === null || results === null) {
      void vscode.window.showInformationMessage(
        'No test results have been shared in this session yet.',
      );
      return;
    }
    if (results.failures.length === 0) {
      void vscode.window.showInformationMessage(
        `All shared tests passed: ${resultsText(results)}.`,
      );
      return;
    }
    const picked = await vscode.window.showQuickPick(
      results.failures.map((failure) => ({
        label: failure.name,
        description: failure.suite,
        detail: failure.message.split('\n')[0] ?? '',
        failure,
      })),
      { placeHolder: `${resultsText(results)}. Choose a failure to open it.` },
    );
    const failure = picked?.failure;
    if (failure?.fileId === null || failure === undefined) {
      return;
    }
    const uri = session.texts.locate(failure.fileId);
    if (uri === null) {
      return;
    }
    const editor = await vscode.window.showTextDocument(uri);
    if (failure.line !== null) {
      const position = new vscode.Position(failure.line, 0);
      editor.selection = new vscode.Selection(position, position);
      editor.revealRange(
        new vscode.Range(position, position),
        vscode.TextEditorRevealType.InCenter,
      );
    }
  }
}
