import { homedir } from 'node:os';
import * as vscode from 'vscode';
import { problemReportUrl, RecentLines } from './problemReport.js';
import type { RedactingLog } from './redactingLog.js';

export const REPORT_PROBLEM_CHOICE = 'Report Problem';

export function problemReportsOffered(): boolean {
  return vscode.workspace.getConfiguration('coedit').get<boolean>('offerProblemReports', false);
}

export class ProblemReporter implements vscode.Disposable {
  private readonly recent = new RecentLines();
  private readonly subscription: () => void;

  constructor(
    log: RedactingLog,
    private readonly extensionVersion: string,
  ) {
    this.subscription = log.onLine.on((line) => {
      this.recent.add(line);
    });
  }

  reportUrl(message: string | null): vscode.Uri {
    return vscode.Uri.parse(
      problemReportUrl(
        {
          message,
          extensionVersion: this.extensionVersion,
          editorVersion: vscode.version,
          platform: `${process.platform} ${process.arch}`,
          lines: this.recent.lines(),
        },
        homedir(),
      ),
      true,
    );
  }

  async report(message: string | null): Promise<void> {
    await vscode.env.openExternal(this.reportUrl(message));
  }

  async showError(message: string): Promise<void> {
    if (!problemReportsOffered()) {
      await vscode.window.showErrorMessage(message);
      return;
    }
    const choice = await vscode.window.showErrorMessage(message, REPORT_PROBLEM_CHOICE);
    if (choice === REPORT_PROBLEM_CHOICE) {
      await this.report(message);
    }
  }

  dispose(): void {
    this.subscription();
  }
}
