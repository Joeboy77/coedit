import { randomBytes } from 'node:crypto';
import { decodeHistory, HistoryReplay, PARTICIPANT_COLORS } from '@coedit/core';
import * as vscode from 'vscode';
import { historyHtml, participantColorVariable, type HistoryView } from './historyHtml.js';

export const HISTORY_VIEW_TYPE = 'coedit.history';

interface FrameRequest {
  readonly type: 'frame';
  readonly docId: string;
  readonly step: number;
}

function isFrameRequest(value: unknown): value is FrameRequest {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { type, docId, step } = value as Record<string, unknown>;
  return type === 'frame' && typeof docId === 'string' && Number.isInteger(step);
}

export function historyViewOf(
  title: string,
  text: string,
): { view: HistoryView; replay: HistoryReplay } {
  const replay = new HistoryReplay(decodeHistory(text));
  const files = replay.files();
  const userIds = [
    ...new Set(
      files.flatMap((file) =>
        file.steps.flatMap((step) => (step.userId === null ? [] : [step.userId])),
      ),
    ),
  ];
  const people = userIds
    .map((userId) => ({ userId, name: replay.nameOf(userId) }))
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((person, index) => ({
      ...person,
      color: participantColorVariable(index % PARTICIPANT_COLORS.length),
    }));
  return { view: { title, files, people, contributions: replay.contributions() }, replay };
}

export class HistoryPanels implements vscode.Disposable {
  private readonly panels = new Set<vscode.WebviewPanel>();
  private shown: HistoryView | null = null;

  get lastShown(): HistoryView | null {
    return this.shown;
  }

  open(title: string, text: string): void {
    const { view, replay } = historyViewOf(title, text);
    const panel = vscode.window.createWebviewPanel(
      HISTORY_VIEW_TYPE,
      title,
      vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [] },
    );
    this.panels.add(panel);
    const nonce = randomBytes(16).toString('base64url');
    panel.webview.html = historyHtml(view, nonce, panel.webview.cspSource);
    const listening = panel.webview.onDidReceiveMessage((message: unknown) => {
      if (isFrameRequest(message)) {
        void panel.webview.postMessage({
          type: 'frame',
          docId: message.docId,
          step: message.step,
          runs: replay.frame(message.docId, message.step).runs,
        });
      }
    });
    panel.onDidDispose(() => {
      listening.dispose();
      this.panels.delete(panel);
    });
    this.shown = view;
  }

  dispose(): void {
    for (const panel of [...this.panels]) {
      panel.dispose();
    }
  }
}
