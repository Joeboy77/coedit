import * as vscode from 'vscode';
import { HostSession } from '../session/hostSession.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from '../ui/commandIds.js';
import {
  isEmptySummary,
  maskSummary,
  summaryMarkdown,
  type SessionSummary,
} from './summaryText.js';

const CREATE = 'Create Summary';
const HAS_SUMMARY = 'coedit.hasSummary';

type Mask = (text: string) => string;

interface Prepared {
  readonly summary: SessionSummary;
  readonly mask: Promise<Mask>;
}

export class SessionSummaries implements vscode.Disposable {
  private last: Prepared | null = null;
  private readonly stop: () => void;

  constructor(private readonly sessions: SessionManager) {
    let watched: HostSession | null = null;
    this.stop = sessions.onDidChange.on((session) => {
      if (session instanceof HostSession) {
        watched = session;
        return;
      }
      const ended = session === null ? watched : null;
      const summary = ended?.finalSummary ?? null;
      watched = null;
      if (ended !== null && summary !== null && !isEmptySummary(summary)) {
        const mask = ended.summaryMask();
        mask.catch(() => undefined);
        this.offer({ summary, mask });
      }
    });
  }

  async create(): Promise<vscode.TextDocument> {
    const { current } = this.sessions;
    const prepared =
      current instanceof HostSession
        ? { summary: await current.summarize(), mask: current.summaryMask() }
        : this.last;
    if (prepared === null) {
      throw new Error('Host a CoEdit session first. Its summary can be created here afterwards.');
    }
    const mask = await prepared.mask;
    const document = await vscode.workspace.openTextDocument({
      language: 'markdown',
      content: summaryMarkdown(maskSummary(prepared.summary, mask), (at) =>
        new Date(at).toLocaleDateString(undefined, { dateStyle: 'long' }),
      ),
    });
    await vscode.window.showTextDocument(document);
    return document;
  }

  dispose(): void {
    this.stop();
  }

  private offer(prepared: Prepared): void {
    this.last = prepared;
    void vscode.commands.executeCommand('setContext', HAS_SUMMARY, true);
    const files = prepared.summary.files.length;
    void vscode.window
      .showInformationMessage(
        `The session is over. ${files === 1 ? '1 file' : `${String(files)} files`} changed. You can create a Markdown summary for a pull request.`,
        CREATE,
      )
      .then((choice) => {
        if (choice === CREATE) {
          void vscode.commands.executeCommand(COMMAND_IDS.sessionSummary);
        }
      });
  }
}
