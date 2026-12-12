import type { Comment, CommentThread } from '@coedit/core';
import type * as Y from 'yjs';
import { toAbsoluteIndex } from '../presence/positions.js';
import { lineColumnAt } from './commentText.js';

export interface ThreadFile {
  readonly path: string;
  readonly text: Y.Text | null;
}

export interface ExportedThread {
  readonly threadId: string;
  readonly path: string;
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly comments: readonly Comment[];
}

function lineOf(text: Y.Text, thread: CommentThread, edge: 'start' | 'end'): number | null {
  const index = toAbsoluteIndex(text, edge === 'start' ? thread.start : thread.end);
  return index === null ? null : lineColumnAt(text.toJSON(), index).line + 1;
}

export function locatedThreads(
  threads: ReadonlyMap<string, CommentThread>,
  locate: (fileId: string) => ThreadFile | null,
): ExportedThread[] {
  const exported: ExportedThread[] = [];
  for (const [threadId, thread] of threads) {
    const file = thread.resolved ? null : locate(thread.fileId);
    if (file === null) {
      continue;
    }
    const startLine = file.text === null ? null : lineOf(file.text, thread, 'start');
    const endLine = file.text === null ? null : lineOf(file.text, thread, 'end');
    exported.push({
      threadId,
      path: file.path,
      startLine,
      endLine: startLine === null || endLine === null ? startLine : Math.max(startLine, endLine),
      comments: thread.comments,
    });
  }
  return exported.sort(
    (left, right) =>
      left.path.localeCompare(right.path) || (left.startLine ?? 0) - (right.startLine ?? 0),
  );
}

export async function openThreads(
  threads: ReadonlyMap<string, CommentThread>,
  locate: (fileId: string) => Promise<ThreadFile | null>,
): Promise<ExportedThread[]> {
  const files = new Map<string, ThreadFile | null>();
  for (const thread of threads.values()) {
    if (!thread.resolved && !files.has(thread.fileId)) {
      files.set(thread.fileId, await locate(thread.fileId));
    }
  }
  return locatedThreads(threads, (fileId) => files.get(fileId) ?? null);
}

export function lineLabel(thread: ExportedThread): string {
  if (thread.startLine === null) {
    return 'line unknown';
  }
  return thread.endLine === null || thread.endLine === thread.startLine
    ? `line ${String(thread.startLine)}`
    : `lines ${String(thread.startLine)}–${String(thread.endLine)}`;
}

export function escapeInline(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, (character) => `\\${character}`);
}

function quoted(body: string): string {
  return body
    .split(/\r?\n/)
    .map((line) => (line.length === 0 ? '>' : `> ${line}`))
    .join('\n');
}

export function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${text.startsWith('`') || text.endsWith('`') ? ` ${text} ` : text}${fence}`;
}

export function commentsMarkdown(
  title: string,
  threads: readonly ExportedThread[],
  dateOf: (at: number) => string,
): string {
  const lines = [`# ${title}`, ''];
  if (threads.length === 0) {
    lines.push('There are no open comment threads.', '');
    return lines.join('\n');
  }
  lines.push(`${String(threads.length)} open thread${threads.length === 1 ? '' : 's'}.`, '');
  for (const thread of threads) {
    lines.push(`## ${codeSpan(thread.path)}, ${lineLabel(thread)}`, '');
    for (const comment of thread.comments) {
      lines.push(
        `**${escapeInline(comment.name)}**, ${dateOf(comment.createdAt)}`,
        '',
        quoted(comment.body),
        '',
      );
    }
  }
  return lines.join('\n');
}
