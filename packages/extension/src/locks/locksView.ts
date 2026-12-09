import { LOCK_DURATIONS_MINUTES, type Lock, type Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import type { DocumentBindings } from '../binding/documentBindings.js';
import { COLOR_INDEXES, cursorColorId, selectionColorId } from '../presence/colorIds.js';
import type { Session } from '../session/session.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from '../ui/commandIds.js';
import { lockPositions } from './lockService.js';
import { durationLabel, lineSpan, lockErrorText, lockLabel } from './lockText.js';

export interface ShownLock {
  readonly lockId: string;
  readonly lock: Lock;
  readonly range: vscode.Range;
  readonly label: string;
}

const BLOCKED_NOTICE_MS = 4_000;

function timeOf(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function lineRange(document: vscode.TextDocument, from: number, to: number): vscode.Range {
  const start = document.positionAt(from);
  const end = document.positionAt(to);
  const endLine = end.character === 0 && end.line > start.line ? end.line - 1 : end.line;
  return new vscode.Range(start.line, 0, endLine, document.lineAt(endLine).text.length);
}

export class LocksView implements vscode.Disposable {
  private readonly bands = new Map<number, vscode.TextEditorDecorationType>(
    COLOR_INDEXES.map((index) => [
      index,
      vscode.window.createTextEditorDecorationType({
        isWholeLine: true,
        backgroundColor: new vscode.ThemeColor(selectionColorId(index)),
        overviewRulerColor: new vscode.ThemeColor(cursorColorId(index)),
        overviewRulerLane: vscode.OverviewRulerLane.Right,
        borderColor: new vscode.ThemeColor(cursorColorId(index)),
        borderStyle: 'solid',
        borderWidth: '0 0 0 3px',
      }),
    ]),
  );
  private readonly label = vscode.window.createTextEditorDecorationType({
    after: {
      color: new vscode.ThemeColor('editorCodeLens.foreground'),
      fontStyle: 'italic',
      margin: '0 0 0 2em',
    },
  });
  private readonly disposables: vscode.Disposable[] = [];
  private readonly unsubscribeSessions: Unsubscribe;
  private readonly noticed = new Set<string>();
  private stopSession: Unsubscribe | null = null;
  private lastBlockedAt = 0;
  private scheduled = false;

  constructor(
    private readonly sessions: SessionManager,
    private readonly bindings: DocumentBindings,
    private readonly onError: (error: unknown) => void,
  ) {
    this.disposables.push(
      vscode.window.onDidChangeVisibleTextEditors(() => {
        this.schedule();
      }),
      vscode.commands.registerCommand(COMMAND_IDS.lockLines, () =>
        this.guard(() => this.pickLock()),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.releaseLock, () =>
        this.guard(() => this.pickRelease()),
      ),
    );
    bindings.setGuard((uri, edit) => this.blocks(uri, edit));
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.bind(session);
    });
    this.bind(sessions.current);
  }

  locksAt(uri: vscode.Uri): ShownLock[] {
    const session = this.sessions.current;
    const shared = session?.texts.at(uri) ?? null;
    const document = vscode.workspace.textDocuments.find(
      (candidate) => candidate.uri.toString() === uri.toString(),
    );
    if (session === null || shared === null || document === undefined) {
      return [];
    }
    const shown: ShownLock[] = [];
    for (const [lockId, lock] of session.locks.locks()) {
      if (lock.fileId !== shared.fileId) {
        continue;
      }
      const offsets = session.locks.rangeOf(lock);
      if (offsets === null || offsets.from >= offsets.to) {
        continue;
      }
      const owner = lock.userId === session.locks.userId ? 'you' : lock.name;
      shown.push({
        lockId,
        lock,
        range: lineRange(document, offsets.from, offsets.to),
        label: lockLabel(owner, timeOf(lock.expiresAt)),
      });
    }
    return shown;
  }

  async lockLines(uri: vscode.Uri, range: vscode.Range, minutes: number): Promise<string> {
    const session = this.requireSession();
    const shared = session.texts.at(uri);
    const document = vscode.workspace.textDocuments.find(
      (candidate) => candidate.uri.toString() === uri.toString(),
    );
    if (shared === null || document === undefined) {
      throw new Error(lockErrorText('invalid_range'));
    }
    await session.texts.whenIdle(uri);
    const endLine =
      range.end.character === 0 && range.end.line > range.start.line
        ? range.end.line - 1
        : range.end.line;
    const from = document.offsetAt(new vscode.Position(range.start.line, 0));
    const to = document.offsetAt(document.lineAt(endLine).rangeIncludingLineBreak.end);
    const outcome = await session.locks.request({
      kind: 'add',
      fileId: shared.fileId,
      ...lockPositions(shared.text, { from, to }),
      minutes,
    });
    if (!outcome.ok) {
      throw new Error(lockErrorText(outcome.error));
    }
    return outcome.lockId;
  }

  async release(lockId: string): Promise<void> {
    const outcome = await this.requireSession().locks.request({ kind: 'release', lockId });
    if (!outcome.ok) {
      throw new Error(lockErrorText(outcome.error));
    }
  }

  dispose(): void {
    this.bindings.setGuard(null);
    this.unsubscribeSessions();
    this.stopSession?.();
    for (const decoration of [...this.bands.values(), this.label]) {
      decoration.dispose();
    }
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private blocks(uri: vscode.Uri, edit: { offset: number; deleteLength: number }): boolean {
    const session = this.sessions.current;
    const shared = session?.texts.at(uri) ?? null;
    if (session === null || shared === null) {
      return false;
    }
    const lock = session.locks.lockAt(shared.fileId, edit);
    if (lock === null) {
      return false;
    }
    this.noticeBlocked(lock);
    return true;
  }

  private noticeBlocked(lock: Lock): void {
    const now = Date.now();
    const text = `${lockLabel(lock.name, timeOf(lock.expiresAt))}. Others cannot edit these lines.`;
    if (now - this.lastBlockedAt > BLOCKED_NOTICE_MS) {
      this.lastBlockedAt = now;
      vscode.window.setStatusBarMessage(`$(lock) ${text}`, BLOCKED_NOTICE_MS);
    }
    const key = `${lock.userId}:${String(lock.createdAt)}`;
    if (!this.noticed.has(key)) {
      this.noticed.add(key);
      void vscode.window.showInformationMessage(text);
    }
  }

  private async pickLock(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const session = this.requireSession();
    if (editor === undefined || session.texts.at(editor.document.uri) === null) {
      throw new Error('Open a shared file and select the lines to lock.');
    }
    if (session.locks.role === 'viewer') {
      throw new Error('Viewers cannot lock lines. Ask the host to make you an editor.');
    }
    const picked = await vscode.window.showQuickPick(
      LOCK_DURATIONS_MINUTES.map((minutes) => ({ label: durationLabel(minutes), minutes })),
      { title: 'Lock the selected lines for', placeHolder: 'Others cannot edit them until then' },
    );
    if (picked === undefined) {
      return;
    }
    const selection = editor.selection;
    await this.lockLines(editor.document.uri, selection, picked.minutes);
    const endLine =
      selection.end.character === 0 && selection.end.line > selection.start.line
        ? selection.end.line - 1
        : selection.end.line;
    void vscode.window.showInformationMessage(
      `Locked ${lineSpan(selection.start.line, endLine)} for ${picked.label}.`,
    );
  }

  private async pickRelease(): Promise<void> {
    const session = this.requireSession();
    const mine = (lock: Lock): boolean =>
      lock.userId === session.locks.userId || session.locks.role === 'host';
    const editor = vscode.window.activeTextEditor;
    if (editor !== undefined) {
      const here = this.locksAt(editor.document.uri).filter(
        (shown) => mine(shown.lock) && shown.range.contains(editor.selection.active),
      );
      const only = here[0];
      if (here.length === 1 && only !== undefined) {
        await this.release(only.lockId);
        return;
      }
    }
    const candidates = [...session.locks.locks()]
      .filter(([, lock]) => mine(lock))
      .map(([lockId, lock]) => {
        const uri = session.texts.get(lock.fileId)?.uri ?? null;
        const shown =
          uri === null ? undefined : this.locksAt(uri).find((item) => item.lockId === lockId);
        const where =
          shown === undefined
            ? (session.texts.pathOf(lock.fileId) ?? 'a shared file')
            : `${session.texts.pathOf(lock.fileId) ?? uri?.path ?? ''}, ${lineSpan(shown.range.start.line, shown.range.end.line)}`;
        return {
          label: where,
          description: lockLabel(
            lock.userId === session.locks.userId ? 'you' : lock.name,
            timeOf(lock.expiresAt),
          ),
          lockId,
        };
      });
    if (candidates.length === 0) {
      void vscode.window.showInformationMessage('There are no locks you can release.');
      return;
    }
    const picked = await vscode.window.showQuickPick(candidates, { title: 'Release a line lock' });
    if (picked !== undefined) {
      await this.release(picked.lockId);
    }
  }

  private bind(session: Session | null): void {
    this.stopSession?.();
    this.stopSession = null;
    this.noticed.clear();
    if (session === null) {
      this.render();
      return;
    }
    const stops = [
      session.locks.onDidChange.on(() => {
        this.schedule();
      }),
      session.texts.onDidChangeText.on(() => {
        this.schedule();
      }),
      session.texts.onDidChangeSet.on(() => {
        this.schedule();
      }),
      session.presence.onChange.on(() => {
        this.schedule();
      }),
    ];
    this.stopSession = () => {
      for (const stop of stops) {
        stop();
      }
    };
    this.render();
  }

  private schedule(): void {
    if (this.scheduled) {
      return;
    }
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.render();
    });
  }

  private render(): void {
    const session = this.sessions.current;
    for (const editor of vscode.window.visibleTextEditors) {
      const shown = session === null ? [] : this.locksAt(editor.document.uri);
      for (const [colorIndex, decoration] of this.bands) {
        editor.setDecorations(
          decoration,
          shown
            .filter((item) => session?.presence.colorOf(item.lock.userId) === colorIndex)
            .map((item) => ({ range: item.range, hoverMessage: item.label })),
        );
      }
      editor.setDecorations(
        this.label,
        shown.map((item) => {
          const line = editor.document.lineAt(item.range.start.line);
          return {
            range: new vscode.Range(line.range.end, line.range.end),
            renderOptions: { after: { contentText: item.label } },
          };
        }),
      );
    }
  }

  private requireSession(): Session {
    const session = this.sessions.current;
    if (session === null) {
      throw new Error('Start or join a CoEdit session first.');
    }
    return session;
  }

  private async guard(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.onError(error);
    }
  }
}
