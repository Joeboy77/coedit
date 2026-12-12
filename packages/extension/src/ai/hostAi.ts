import {
  AcceptedSuggestion,
  toAbsoluteIndex,
  toRelativePosition,
  type AiAsk,
  type AiFileChange,
  type AiHandler,
  type AiReply,
  type AiState,
  type CommentThread,
  type DraftSuggestion,
  type EditSpan,
  type HostAiRoom,
  type HostComments,
  type HostSuggestions,
  type Unsubscribe,
} from '@coedit/core';
import { randomId, type AiProviderName } from '@coedit/protocol';
import type * as vscode from 'vscode';
import type * as Y from 'yjs';
import {
  buildPrompt,
  commentQuestion,
  locateEdit,
  MAX_REPLY_CHARS,
  mentionedPaths,
  parseReply,
  replyWithNotes,
  type HistoryEntry,
  type PromptFile,
} from './aiPrompt.js';

export interface AiModel {
  readonly provider: AiProviderName;
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  send(prompt: string, token: vscode.CancellationToken): AsyncIterable<string>;
}

export interface AiModels {
  list(): Promise<AiModel[]>;
}

export interface SharedTextFile {
  readonly fileId: string;
  readonly path: string;
}

export interface Masking {
  mask(text: string): string;
}

export interface HostAiOptions {
  readonly room: HostAiRoom;
  readonly model: AiModel;
  readonly suggestions: HostSuggestions;
  readonly comments: HostComments;
  readonly sharedFiles: () => SharedTextFile[];
  readonly canCreate: (path: string) => boolean;
  readonly changeFile: (change: AiFileChange, aiId: string) => Promise<string | null>;
  readonly load: (fileId: string) => Promise<Y.Text | null>;
  readonly readMasker: () => Promise<Masking>;
  readonly credit: (fileId: string, authorId: string) => void;
  readonly flush: () => void;
  readonly locked: (aiId: string, fileId: string, edit: EditSpan) => boolean;
  readonly newToken: () => { token: vscode.CancellationToken; cancel(): void; dispose(): void };
  readonly now?: () => number;
}

interface Located {
  readonly text: Y.Text;
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

function linesOf(text: Y.Text, thread: CommentThread): { start: number; end: number } | null {
  const from = toAbsoluteIndex(text, thread.start);
  const to = toAbsoluteIndex(text, thread.end);
  if (from === null || to === null) {
    return null;
  }
  const content = text.toJSON();
  const start = content.slice(0, from).split('\n').length;
  const end = content.slice(0, Math.max(from, to)).split('\n').length;
  return { start, end };
}

export class HostAi implements AiHandler {
  private readonly stops: Unsubscribe[] = [];
  private readonly seen = new Set<string>();
  private readonly running = new Set<{ cancel(): void }>();
  private disposed = false;

  constructor(private readonly options: HostAiOptions) {
    for (const thread of options.comments.threads().values()) {
      for (const comment of thread.comments) {
        this.seen.add(comment.id);
      }
    }
    options.room.setHandler(this);
    this.stops.push(
      options.comments.onDidChange.on(() => {
        this.checkComments();
      }),
    );
  }

  async answer(ask: AiAsk, state: AiState): Promise<AiReply> {
    const files = this.options.sharedFiles();
    const focusFile =
      ask.fileId === null ? null : (files.find((file) => file.fileId === ask.fileId) ?? null);
    const chosen = new Map<string, SharedTextFile>();
    if (focusFile !== null) {
      chosen.set(focusFile.fileId, focusFile);
    }
    const mentioned = mentionedPaths(
      ask.text,
      files.map((file) => file.path),
    );
    for (const file of files) {
      if (mentioned.includes(file.path) && chosen.size < 8) {
        chosen.set(file.fileId, file);
      }
    }
    const contents: PromptFile[] = [];
    for (const file of chosen.values()) {
      const text = await this.options.load(file.fileId);
      if (text !== null) {
        contents.push({ path: file.path, text: text.toJSON() });
      }
    }
    this.moveTo(state, focusFile?.fileId ?? null, ask.lines?.start ?? null, true);
    const masker = await this.options.readMasker();
    const prompt = buildPrompt(
      {
        asker: ask.name,
        request: ask.text,
        paths: files.map((file) => file.path),
        files: contents,
        focus: focusFile === null ? null : { path: focusFile.path, lines: ask.lines },
        thread: this.threadContext(ask),
        history: this.history(ask),
        direct: state.direct,
      },
      (text) => masker.mask(text),
    );
    const reply = await this.complete(prompt);
    const parsed = parseReply(reply);
    const failed: string[] = [];
    const byFile = new Map<string, Located[]>();
    for (const edit of parsed.edits) {
      const file = files.find((candidate) => candidate.path === edit.path);
      const text = file === undefined ? null : await this.options.load(file.fileId);
      const found = text === null ? null : locateEdit(text.toJSON(), edit);
      if (file === undefined || text === null || found === null) {
        failed.push(edit.path);
        continue;
      }
      const list = byFile.get(file.fileId) ?? [];
      const overlaps = list.some((item) => found.from < item.to && item.from < found.to);
      if (overlaps) {
        failed.push(edit.path);
        continue;
      }
      list.push({ text, ...found });
      byFile.set(file.fileId, list);
    }
    const current = this.options.room.state();
    const direct = current?.direct ?? state.direct;
    const suggestionIds: string[] = [];
    const locked: string[] = [];
    let applied = 0;
    let firstFile: string | null = null;
    for (const [fileId, located] of byFile) {
      firstFile ??= fileId;
      if (direct) {
        const free = located.filter(
          ({ from, to }) =>
            !this.options.locked(state.aiId, fileId, {
              offset: from,
              deleteLength: to - from,
            }),
        );
        if (free.length < located.length) {
          const path = files.find((file) => file.fileId === fileId)?.path ?? 'a file';
          locked.push(...Array.from({ length: located.length - free.length }, () => path));
        }
        applied += this.applyDirect(state.aiId, fileId, free);
        continue;
      }
      const drafts: DraftSuggestion[] = located.map((item) => ({
        id: randomId(),
        start: toRelativePosition(item.text, item.from),
        end: toRelativePosition(item.text, item.to, -1),
        insert: item.insert,
        original: item.text.toJSON().slice(item.from, item.to),
      }));
      const outcome = await this.options.suggestions.suggestAs(
        { userId: state.aiId, name: state.name },
        fileId,
        drafts,
      );
      if (outcome.ok) {
        suggestionIds.push(...outcome.ids);
        applied += outcome.ids.length;
      } else {
        failed.push(
          ...located.map(() => files.find((file) => file.fileId === fileId)?.path ?? 'a file'),
        );
      }
    }
    const firstEdit = firstFile === null ? null : (byFile.get(firstFile)?.[0] ?? null);
    if (firstFile !== null && firstEdit !== null) {
      const line = firstEdit.text.toJSON().slice(0, firstEdit.from).split('\n').length;
      this.moveTo(state, firstFile, line, false);
    } else {
      this.moveTo(state, focusFile?.fileId ?? null, ask.lines?.start ?? null, false);
    }
    const refused: string[] = [];
    const proposals: Omit<AiFileChange, 'askId' | 'at'>[] = [];
    const paths = new Set(files.map((file) => file.path));
    for (const op of parsed.fileOps) {
      const allowed =
        op.kind === 'create'
          ? this.options.canCreate(op.path)
          : paths.has(op.path) && (op.kind === 'delete' || this.options.canCreate(op.to));
      if (!allowed) {
        refused.push(op.kind === 'rename' ? `${op.path} -> ${op.to}` : op.path);
        continue;
      }
      proposals.push({
        kind: op.kind,
        path: op.path,
        to: op.kind === 'rename' ? op.to : null,
        content: op.kind === 'create' ? op.content : null,
      });
    }
    const proposed = this.options.room.propose(ask.askId, proposals).length;
    const text = replyWithNotes(
      parsed.text.length === 0 && proposed > 0
        ? `I proposed ${String(proposed)} file change${proposed === 1 ? '' : 's'}.`
        : parsed.text,
      failed,
      applied,
      refused,
      locked,
    );
    if (ask.threadId !== null) {
      this.options.comments.replyAs(
        { userId: state.aiId, name: state.name, role: 'editor' },
        ask.threadId,
        text.slice(0, 10_000),
      );
      this.options.flush();
    }
    return { text, fileId: firstFile ?? ask.fileId, suggestionIds };
  }

  async applyFile(change: AiFileChange, state: AiState): Promise<string | null> {
    const failure = await this.options.changeFile(change, state.aiId);
    if (failure === null && change.kind !== 'delete') {
      const path = change.kind === 'rename' ? change.to : change.path;
      const fileId = this.options.sharedFiles().find((file) => file.path === path)?.fileId ?? null;
      this.moveTo(state, fileId, 1, false);
    }
    return failure;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const stop of this.stops) {
      stop();
    }
    for (const run of this.running) {
      run.cancel();
    }
    this.running.clear();
    this.options.room.setHandler(null);
  }

  private async complete(prompt: string): Promise<string> {
    const source = this.options.newToken();
    this.running.add(source);
    try {
      let reply = '';
      for await (const piece of this.options.model.send(prompt, source.token)) {
        reply += piece;
        if (reply.length >= MAX_REPLY_CHARS || this.disposed) {
          source.cancel();
          break;
        }
      }
      return reply.slice(0, MAX_REPLY_CHARS);
    } finally {
      this.running.delete(source);
      source.dispose();
    }
  }

  private applyDirect(aiId: string, fileId: string, located: readonly Located[]): number {
    const sorted = [...located].sort((left, right) => right.from - left.from);
    const text = sorted[0]?.text;
    if (text === undefined) {
      return 0;
    }
    const replace = (): void => {
      for (const item of sorted) {
        if (item.to > item.from) {
          text.delete(item.from, item.to - item.from);
        }
        if (item.insert.length > 0) {
          text.insert(item.from, item.insert);
        }
      }
    };
    if (text.doc === null) {
      replace();
    } else {
      text.doc.transact(replace, new AcceptedSuggestion(aiId));
    }
    this.options.flush();
    this.options.credit(fileId, aiId);
    return sorted.length;
  }

  private moveTo(
    state: AiState,
    fileId: string | null,
    line: number | null,
    typing: boolean,
  ): void {
    if (this.disposed || this.options.room.state()?.aiId !== state.aiId) {
      return;
    }
    if (fileId === null) {
      this.options.room.setPresence({
        user: { id: state.aiId, name: state.name },
        fileId: null,
        selections: [],
        visible: null,
        following: null,
        typingAt: typing ? (this.options.now ?? Date.now)() : null,
      });
      return;
    }
    void this.options.load(fileId).then((text) => {
      if (text === null || this.disposed || this.options.room.state()?.aiId !== state.aiId) {
        return;
      }
      const content = text.toJSON();
      let offset = 0;
      for (let current = 1; current < (line ?? 1); current += 1) {
        const next = content.indexOf('\n', offset);
        if (next < 0) {
          break;
        }
        offset = next + 1;
      }
      const position = toRelativePosition(text, offset);
      this.options.room.setPresence({
        user: { id: state.aiId, name: state.name },
        fileId,
        selections: [{ anchor: position, head: position }],
        visible: null,
        following: null,
        typingAt: typing ? (this.options.now ?? Date.now)() : null,
      });
    });
  }

  private history(ask: AiAsk): HistoryEntry[] {
    return this.options.room
      .messages()
      .map(([, message]) => message)
      .filter((message) => message.askId !== ask.askId && message.kind !== 'error')
      .sort((left, right) => left.at - right.at)
      .map((message) => ({ name: message.name, text: message.text }));
  }

  private threadContext(ask: AiAsk): string[] {
    if (ask.threadId === null) {
      return [];
    }
    const thread = this.options.comments.threads().get(ask.threadId);
    return (thread?.comments ?? [])
      .slice(0, -1)
      .map((comment) => `${comment.name}: ${comment.body}`);
  }

  private checkComments(): void {
    const state = this.options.room.state();
    if (this.disposed || state === null) {
      return;
    }
    for (const [threadId, thread] of this.options.comments.threads()) {
      for (const comment of thread.comments) {
        if (this.seen.has(comment.id)) {
          continue;
        }
        this.seen.add(comment.id);
        const question = comment.userId === state.aiId ? null : commentQuestion(comment.body);
        if (question !== null) {
          void this.askFromThread(state, threadId, thread, comment.userId, question);
        }
      }
    }
  }

  private async askFromThread(
    state: AiState,
    threadId: string,
    thread: CommentThread,
    userId: string,
    question: string,
  ): Promise<void> {
    const text = await this.options.load(thread.fileId);
    const outcome = this.options.room.askFromComment(
      userId,
      {
        text: question.slice(0, 4_000),
        fileId: thread.fileId,
        lines: text === null ? null : linesOf(text, thread),
      },
      threadId,
    );
    if (!outcome.ok && this.options.room.state()?.aiId === state.aiId) {
      const why =
        outcome.error === 'forbidden'
          ? 'The host has not allowed you to ask me.'
          : outcome.error === 'rate_limited'
            ? 'You have asked me a lot recently. Try again later.'
            : outcome.error === 'busy'
              ? 'I am still working on your last request.'
              : 'I could not take that request.';
      this.options.comments.replyAs(
        { userId: state.aiId, name: state.name, role: 'editor' },
        threadId,
        why,
      );
      this.options.flush();
    }
  }
}
