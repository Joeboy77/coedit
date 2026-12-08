import type { CommentThread, Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import { toAbsoluteIndex, toRelativePosition } from '../presence/positions.js';
import type { Session } from '../session/session.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from '../ui/commandIds.js';
import { commentErrorText, lineColumnAt, offsetAt, threadSummary } from './commentText.js';

export const COMMENT_CONTROLLER_ID = 'coedit';

class SharedComment implements vscode.Comment {
  readonly mode = vscode.CommentMode.Preview;

  constructor(
    readonly threadId: string,
    readonly commentId: string,
    readonly body: vscode.MarkdownString,
    readonly author: vscode.CommentAuthorInformation,
    readonly contextValue: string,
    readonly timestamp: Date,
  ) {}
}

function plainMarkdown(text: string): vscode.MarkdownString {
  const markdown = new vscode.MarkdownString(text);
  markdown.isTrusted = false;
  markdown.supportHtml = false;
  return markdown;
}

export class CommentsView implements vscode.Disposable {
  private readonly controller: vscode.CommentController;
  private readonly shown = new Map<string, vscode.CommentThread>();
  private readonly threadIds = new WeakMap<vscode.CommentThread, string>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly unsubscribeSessions: Unsubscribe;
  private stopSession: Unsubscribe | null = null;
  private scheduled = false;

  constructor(private readonly sessions: SessionManager) {
    this.controller = vscode.comments.createCommentController(COMMENT_CONTROLLER_ID, 'CoEdit');
    this.controller.options = {
      prompt: 'Comment for everyone in the session',
      placeHolder: 'Everyone in the CoEdit session sees this comment',
    };
    this.controller.commentingRangeProvider = {
      provideCommentingRanges: (document) =>
        (this.sessions.current?.texts.at(document.uri) ?? null) === null
          ? []
          : [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)],
    };
    this.disposables.push(
      new vscode.Disposable(() => {
        this.controller.dispose();
      }),
      vscode.commands.registerCommand(COMMAND_IDS.commentCreate, (reply: vscode.CommentReply) =>
        this.guard(() => this.create(reply)),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.commentReply, (reply: vscode.CommentReply) =>
        this.guard(() => this.reply(reply)),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.commentResolve, (thread: vscode.CommentThread) =>
        this.guard(() => this.resolve(thread, true)),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.commentReopen, (thread: vscode.CommentThread) =>
        this.guard(() => this.resolve(thread, false)),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.commentDelete, (comment: unknown) =>
        this.guard(() => this.remove(comment)),
      ),
    );
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.bind(session);
    });
    this.bind(sessions.current);
  }

  threadsAt(uri: vscode.Uri): readonly vscode.CommentThread[] {
    const key = uri.toString();
    return [...this.shown.values()].filter((thread) => thread.uri.toString() === key);
  }

  async addComment(uri: vscode.Uri, range: vscode.Range, body: string): Promise<string> {
    const session = this.requireSession();
    const shared = session.texts.at(uri);
    if (shared === null) {
      throw new Error('Only shared files can have CoEdit comments.');
    }
    const content = shared.text.toJSON();
    const outcome = await session.comments.request({
      kind: 'add',
      fileId: shared.fileId,
      start: toRelativePosition(shared.text, offsetAt(content, range.start)),
      end: toRelativePosition(shared.text, offsetAt(content, range.end)),
      body,
    });
    if (!outcome.ok) {
      throw new Error(commentErrorText(outcome.error));
    }
    return outcome.threadId;
  }

  dispose(): void {
    this.unsubscribeSessions();
    this.stopSession?.();
    this.clear();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private bind(session: Session | null): void {
    this.stopSession?.();
    this.stopSession = null;
    this.clear();
    if (session === null) {
      return;
    }
    const stops = [
      session.comments.onDidChange.on(() => {
        this.schedule();
      }),
      session.texts.onDidChangeText.on(() => {
        this.schedule();
      }),
      session.texts.onDidChangeSet.on(() => {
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
    if (session === null) {
      this.clear();
      return;
    }
    const threads = session.comments.threads();
    for (const [threadId, shown] of this.shown) {
      if (!threads.has(threadId)) {
        shown.dispose();
        this.shown.delete(threadId);
      }
    }
    for (const [threadId, thread] of threads) {
      this.show(session, threadId, thread);
    }
  }

  private show(session: Session, threadId: string, thread: CommentThread): void {
    const shared = session.texts.get(thread.fileId);
    const existing = this.shown.get(threadId);
    if (shared === null) {
      existing?.dispose();
      this.shown.delete(threadId);
      return;
    }
    const content = shared.text.toJSON();
    const startIndex = toAbsoluteIndex(shared.text, thread.start);
    const endIndex = toAbsoluteIndex(shared.text, thread.end) ?? startIndex;
    const start = lineColumnAt(content, startIndex ?? endIndex ?? 0);
    const end = lineColumnAt(content, Math.max(startIndex ?? 0, endIndex ?? 0));
    const range = new vscode.Range(start.line, start.character, end.line, end.character);
    const canModerate = session.role === 'host';
    const comments = thread.comments.map(
      (comment) =>
        new SharedComment(
          threadId,
          comment.id,
          plainMarkdown(comment.body),
          { name: comment.name },
          canModerate || comment.userId === session.comments.userId
            ? 'coedit.deletable'
            : 'coedit.comment',
          new Date(comment.createdAt),
        ),
    );
    const target = existing?.uri.toString() === shared.uri.toString() ? existing : undefined;
    if (target === undefined) {
      existing?.dispose();
      const created = this.controller.createCommentThread(shared.uri, range, comments);
      created.collapsibleState = thread.resolved
        ? vscode.CommentThreadCollapsibleState.Collapsed
        : vscode.CommentThreadCollapsibleState.Expanded;
      this.threadIds.set(created, threadId);
      this.shown.set(threadId, created);
      this.decorate(created, thread, range, comments);
      return;
    }
    this.decorate(target, thread, range, comments);
  }

  private decorate(
    shown: vscode.CommentThread,
    thread: CommentThread,
    range: vscode.Range,
    comments: readonly SharedComment[],
  ): void {
    if (shown.range?.isEqual(range) !== true) {
      shown.range = range;
    }
    shown.comments = comments;
    shown.label = threadSummary(thread);
    shown.canReply = true;
    shown.contextValue = thread.resolved ? 'coedit.resolved' : 'coedit.open';
    shown.state = thread.resolved
      ? vscode.CommentThreadState.Resolved
      : vscode.CommentThreadState.Unresolved;
  }

  private clear(): void {
    for (const shown of this.shown.values()) {
      shown.dispose();
    }
    this.shown.clear();
  }

  private requireSession(): Session {
    const session = this.sessions.current;
    if (session === null) {
      throw new Error('Join or start a CoEdit session to comment.');
    }
    return session;
  }

  private async guard(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  private async create(reply: vscode.CommentReply): Promise<void> {
    const range = reply.thread.range ?? new vscode.Range(0, 0, 0, 0);
    try {
      await this.addComment(reply.thread.uri, range, reply.text);
    } finally {
      reply.thread.dispose();
    }
  }

  private async reply(reply: vscode.CommentReply): Promise<void> {
    const threadId = this.threadIds.get(reply.thread);
    if (threadId === undefined) {
      await this.create(reply);
      return;
    }
    await this.request({ kind: 'reply', threadId, body: reply.text });
  }

  private async resolve(thread: vscode.CommentThread, resolved: boolean): Promise<void> {
    const threadId = this.threadIds.get(thread);
    if (threadId !== undefined) {
      await this.request({ kind: 'resolve', threadId, resolved });
    }
  }

  private async remove(comment: unknown): Promise<void> {
    if (comment instanceof SharedComment) {
      await this.request({
        kind: 'delete',
        threadId: comment.threadId,
        commentId: comment.commentId,
      });
    }
  }

  private async request(operation: Parameters<Session['comments']['request']>[0]): Promise<void> {
    const outcome = await this.requireSession().comments.request(operation);
    if (!outcome.ok) {
      throw new Error(commentErrorText(outcome.error));
    }
  }
}
