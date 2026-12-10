import type { Suggestion, Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import { COLOR_INDEXES, cursorColorId } from '../presence/colorIds.js';
import { HostSession } from '../session/hostSession.js';
import type { Session } from '../session/session.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from '../ui/commandIds.js';
import {
  acceptedText,
  describeChange,
  rejectedText,
  snippet,
  suggestionErrorText,
  suggestionLabel,
} from './suggestionText.js';

export interface ShownSuggestion {
  readonly id: string;
  readonly suggestion: Suggestion;
  readonly range: vscode.Range;
  readonly stale: boolean;
}

interface PickedSuggestion extends vscode.QuickPickItem {
  readonly id: string;
}

export class SuggestionsView implements vscode.Disposable {
  private readonly removed = vscode.window.createTextEditorDecorationType({
    textDecoration: 'line-through',
    backgroundColor: new vscode.ThemeColor('diffEditor.removedTextBackground'),
  });
  private readonly added = new Map<number, vscode.TextEditorDecorationType>(
    COLOR_INDEXES.map((index) => [
      index,
      vscode.window.createTextEditorDecorationType({
        after: {
          color: new vscode.ThemeColor(cursorColorId(index)),
          backgroundColor: new vscode.ThemeColor('diffEditor.insertedTextBackground'),
          margin: '0 0 0 1px',
        },
        overviewRulerColor: new vscode.ThemeColor(cursorColorId(index)),
        overviewRulerLane: vscode.OverviewRulerLane.Center,
      }),
    ]),
  );
  private readonly pending = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('diffEditor.insertedTextBackground'),
    border: '1px dashed',
    borderColor: new vscode.ThemeColor('editorInfo.foreground'),
  });
  private readonly disposables: vscode.Disposable[] = [];
  private readonly unsubscribeSessions: Unsubscribe;
  private stopSession: Unsubscribe | null = null;
  private scheduled = false;

  constructor(
    private readonly sessions: SessionManager,
    private readonly onError: (error: unknown) => void,
  ) {
    this.disposables.push(
      vscode.window.onDidChangeVisibleTextEditors(() => {
        this.schedule();
      }),
      vscode.commands.registerCommand(COMMAND_IDS.acceptSuggestion, (id: unknown) =>
        this.guard(() => this.decide('accept', id)),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.rejectSuggestion, (id: unknown) =>
        this.guard(() => this.decide('reject', id)),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.acceptAllSuggestions, () =>
        this.guard(() => this.decideMany('accept')),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.rejectAllSuggestions, () =>
        this.guard(() => this.decideMany('reject')),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.reviewSuggestions, () =>
        this.guard(() => this.review()),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.toggleSuggestEveryone, () =>
        this.guard(() => this.toggleEveryone()),
      ),
    );
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.bind(session);
    });
    this.bind(sessions.current);
  }

  suggestionsAt(uri: vscode.Uri): ShownSuggestion[] {
    const session = this.sessions.current;
    const shared = session?.texts.at(uri) ?? null;
    const document = vscode.workspace.textDocuments.find(
      (candidate) => candidate.uri.toString() === uri.toString(),
    );
    if (session === null || shared === null || document === undefined) {
      return [];
    }
    if (session.suggestions.suggesting) {
      return [];
    }
    const shown: ShownSuggestion[] = [];
    for (const [id, suggestion] of session.suggestions.suggestions()) {
      if (suggestion.fileId !== shared.fileId) {
        continue;
      }
      const offsets = session.suggestions.rangeOf(suggestion);
      if (offsets === null) {
        continue;
      }
      shown.push({
        id,
        suggestion,
        range: new vscode.Range(document.positionAt(offsets.from), document.positionAt(offsets.to)),
        stale: session.suggestions.isStale(suggestion),
      });
    }
    return shown.sort((first, second) => first.range.start.compareTo(second.range.start));
  }

  async decide(kind: 'accept' | 'reject', id: unknown): Promise<string[]> {
    const session = this.requireSession();
    const ids = typeof id === 'string' ? [id] : await this.pickOne(session, kind);
    if (ids.length === 0) {
      return [];
    }
    return this.send(session, kind, ids);
  }

  dispose(): void {
    this.unsubscribeSessions();
    this.stopSession?.();
    for (const decoration of [this.removed, this.pending, ...this.added.values()]) {
      decoration.dispose();
    }
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private async send(
    session: Session,
    kind: 'accept' | 'reject',
    ids: string[],
  ): Promise<string[]> {
    const outcome = await session.suggestions.request({ kind, ids });
    if (!outcome.ok) {
      throw new Error(suggestionErrorText(outcome.error));
    }
    if (outcome.ids.length > 0) {
      vscode.window.setStatusBarMessage(
        `$(check) ${kind === 'accept' ? acceptedText(outcome.ids.length) : rejectedText(outcome.ids.length)}`,
        4_000,
      );
    }
    if (outcome.ids.length < ids.length) {
      void vscode.window.showWarningMessage(
        `${String(ids.length - outcome.ids.length)} could not be ${kind === 'accept' ? 'accepted' : 'rejected'} because the code changed or they were already closed.`,
      );
    }
    return outcome.ids;
  }

  private choices(session: Session): PickedSuggestion[] {
    const mine = (suggestion: Suggestion): boolean =>
      suggestion.authorId === session.suggestions.userId;
    return [...session.suggestions.suggestions()]
      .filter(([, suggestion]) => session.suggestions.canReview() || mine(suggestion))
      .map(([id, suggestion]) => ({
        id,
        label: describeChange(suggestion.original, suggestion.insert),
        description: `${mine(suggestion) ? 'you' : suggestion.name} · ${session.texts.pathOf(suggestion.fileId) ?? 'a shared file'}`,
        ...(session.suggestions.isStale(suggestion)
          ? { detail: 'The code changed since this was suggested.' }
          : {}),
      }));
  }

  private async pickOne(session: Session, kind: 'accept' | 'reject'): Promise<string[]> {
    const editor = vscode.window.activeTextEditor;
    if (editor !== undefined) {
      const active = editor.selection.active;
      const here = this.suggestionsAt(editor.document.uri).filter(
        (shown) => shown.range.contains(active) || shown.range.end.isEqual(active),
      );
      const only = here[0];
      if (here.length === 1 && only !== undefined) {
        return [only.id];
      }
    }
    const choices = this.choices(session);
    if (choices.length === 0) {
      void vscode.window.showInformationMessage('There are no suggestions waiting.');
      return [];
    }
    const picked = await vscode.window.showQuickPick(choices, {
      title: kind === 'accept' ? 'Accept a suggestion' : 'Reject a suggestion',
      matchOnDescription: true,
    });
    return picked === undefined ? [] : [picked.id];
  }

  private async decideMany(kind: 'accept' | 'reject'): Promise<void> {
    const session = this.requireSession();
    const open = [...session.suggestions.suggestions()];
    if (open.length === 0) {
      void vscode.window.showInformationMessage('There are no suggestions waiting.');
      return;
    }
    const authors = new Map<string, string>();
    for (const [, suggestion] of open) {
      authors.set(suggestion.authorId, suggestion.name);
    }
    const everyone = { label: `All ${String(open.length)} suggestions`, authorId: null };
    const picked = await vscode.window.showQuickPick(
      [
        everyone,
        ...[...authors].map(([authorId, name]) => ({
          label: `All from ${name}`,
          description: `${String(open.filter(([, suggestion]) => suggestion.authorId === authorId).length)} waiting`,
          authorId,
        })),
      ],
      { title: kind === 'accept' ? 'Accept suggestions' : 'Reject suggestions' },
    );
    if (picked === undefined) {
      return;
    }
    const ids = open
      .filter(
        ([, suggestion]) => picked.authorId === null || suggestion.authorId === picked.authorId,
      )
      .map(([id]) => id);
    await this.send(session, kind, ids);
  }

  private async review(): Promise<void> {
    const session = this.requireSession();
    const choices = this.choices(session);
    if (choices.length === 0) {
      void vscode.window.showInformationMessage(
        session.suggestions.suggesting
          ? 'You have no suggestions waiting. Type in a shared file to suggest a change.'
          : 'There are no suggestions waiting.',
      );
      return;
    }
    const picked = await vscode.window.showQuickPick(choices, {
      title: 'Suggestions',
      placeHolder: 'Pick one to see it in its file',
      matchOnDescription: true,
    });
    if (picked === undefined) {
      return;
    }
    const suggestion = session.suggestions.suggestions().get(picked.id);
    const uri = suggestion === undefined ? null : session.texts.locate(suggestion.fileId);
    if (suggestion === undefined || uri === null) {
      return;
    }
    await session.texts.ensure(suggestion.fileId);
    const document = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(document);
    const offsets = session.suggestions.rangeOf(suggestion);
    if (offsets !== null) {
      const from = document.positionAt(session.texts.toEditor(suggestion.fileId, offsets.from));
      editor.selection = new vscode.Selection(from, from);
      editor.revealRange(new vscode.Range(from, from), vscode.TextEditorRevealType.InCenter);
    }
    if (!session.suggestions.canReview()) {
      return;
    }
    const accept = 'Accept';
    const reject = 'Reject';
    const choice = await vscode.window.showInformationMessage(
      suggestionLabel(suggestion.name, suggestion.original, suggestion.insert),
      accept,
      reject,
    );
    if (choice !== undefined) {
      await this.send(session, choice === accept ? 'accept' : 'reject', [picked.id]);
    }
  }

  private async toggleEveryone(): Promise<void> {
    const session = this.sessions.current;
    if (!(session instanceof HostSession)) {
      throw new Error('Only the host can change how guests edit.');
    }
    const on = !session.suggestions.everyone;
    session.suggestions.setEveryone(on);
    void vscode.window.showInformationMessage(
      on
        ? 'Guests who could edit now suggest changes instead. You or an editor accept each one.'
        : 'Guests switched to suggesting by this setting can edit directly again.',
    );
    await Promise.resolve();
  }

  private bind(session: Session | null): void {
    this.stopSession?.();
    this.stopSession = null;
    if (session === null) {
      this.render();
      return;
    }
    const stops = [
      session.suggestions.onDidChange.on(() => {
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

  private hover(shown: ShownSuggestion, session: Session): vscode.MarkdownString {
    const args = encodeURIComponent(JSON.stringify([shown.id]));
    const markdown = new vscode.MarkdownString(undefined, true);
    markdown.isTrusted = {
      enabledCommands: [COMMAND_IDS.acceptSuggestion, COMMAND_IDS.rejectSuggestion],
    };
    markdown.appendText(
      `${shown.suggestion.authorId === session.suggestions.userId ? 'You' : shown.suggestion.name} suggested: ${describeChange(shown.suggestion.original, shown.suggestion.insert)}`,
    );
    if (shown.suggestion.insert.includes('\n')) {
      markdown.appendCodeblock(shown.suggestion.insert);
    }
    if (shown.stale) {
      markdown.appendMarkdown('\n\n');
      markdown.appendText('The code changed since this was suggested, so it can only be rejected.');
    }
    const links: string[] = [];
    if (session.suggestions.canReview() && !shown.stale) {
      links.push(`[Accept](command:${COMMAND_IDS.acceptSuggestion}?${args})`);
    }
    if (
      session.suggestions.canReview() ||
      shown.suggestion.authorId === session.suggestions.userId
    ) {
      links.push(`[Reject](command:${COMMAND_IDS.rejectSuggestion}?${args})`);
    }
    if (links.length > 0) {
      markdown.appendMarkdown(`\n\n${links.join(' · ')}`);
    }
    return markdown;
  }

  private render(): void {
    const session = this.sessions.current;
    for (const editor of vscode.window.visibleTextEditors) {
      if (session === null) {
        editor.setDecorations(this.removed, []);
        editor.setDecorations(this.pending, []);
        for (const decoration of this.added.values()) {
          editor.setDecorations(decoration, []);
        }
        continue;
      }
      const shown = this.suggestionsAt(editor.document.uri);
      editor.setDecorations(
        this.removed,
        shown
          .filter((item) => !item.range.isEmpty)
          .map((item) => ({ range: item.range, hoverMessage: this.hover(item, session) })),
      );
      for (const [colorIndex, decoration] of this.added) {
        editor.setDecorations(
          decoration,
          shown
            .filter((item) => session.presence.colorOf(item.suggestion.authorId) === colorIndex)
            .map((item) => ({
              range: new vscode.Range(item.range.end, item.range.end),
              hoverMessage: this.hover(item, session),
              renderOptions: {
                after: {
                  contentText:
                    item.suggestion.insert === ''
                      ? `⌫ ${item.suggestion.name}`
                      : `${snippet(item.suggestion.insert)}${item.stale ? ' (out of date)' : ''}`,
                },
              },
            })),
        );
      }
      editor.setDecorations(this.pending, this.ownPending(editor, session));
    }
  }

  private ownPending(editor: vscode.TextEditor, session: Session): vscode.DecorationOptions[] {
    const shared = session.texts.at(editor.document.uri);
    const draft = shared === null ? null : session.suggestions.draftOf(shared.fileId);
    if (draft === null) {
      return [];
    }
    const options: vscode.DecorationOptions[] = [];
    let shift = 0;
    for (const hunk of draft.resolved()) {
      const from = hunk.from + shift;
      const to = from + hunk.insert.length;
      shift += hunk.insert.length - (hunk.to - hunk.from);
      const hoverMessage = new vscode.MarkdownString(undefined, true);
      hoverMessage.appendText(
        `Your suggestion: ${describeChange(hunk.original, hunk.insert)}. It is waiting for the host or an editor.${hunk.stale ? ' Someone changed this code since, so it can only be rejected.' : ''}`,
      );
      options.push({
        range: new vscode.Range(
          editor.document.positionAt(from),
          editor.document.positionAt(Math.max(to, from)),
        ),
        hoverMessage,
        ...(hunk.insert === ''
          ? {
              renderOptions: {
                before: { contentText: '⌫', color: new vscode.ThemeColor('editorInfo.foreground') },
              },
            }
          : {}),
      });
    }
    return options;
  }

  private requireSession(): Session {
    const session = this.sessions.current;
    if (session === null) {
      throw new Error('Start or join a CoEdit session first.');
    }
    return session;
  }

  private async guard(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.onError(error);
    }
  }
}
