import type { CommentError, CommentThread } from '@coedit/core';

export interface LineColumn {
  readonly line: number;
  readonly character: number;
}

export function lineColumnAt(content: string, offset: number): LineColumn {
  const clamped = Math.max(0, Math.min(offset, content.length));
  let line = 0;
  let lineStart = 0;
  for (let index = content.indexOf('\n'); index !== -1 && index < clamped;) {
    line += 1;
    lineStart = index + 1;
    index = content.indexOf('\n', lineStart);
  }
  return { line, character: clamped - lineStart };
}

export function offsetAt(content: string, position: LineColumn): number {
  let offset = 0;
  for (let line = 0; line < position.line; line += 1) {
    const next = content.indexOf('\n', offset);
    if (next === -1) {
      return content.length;
    }
    offset = next + 1;
  }
  const lineEnd = content.indexOf('\n', offset);
  const end = lineEnd === -1 ? content.length : lineEnd;
  return Math.min(offset + Math.max(0, position.character), end);
}

const ERROR_TEXT: Readonly<Record<CommentError, string>> = {
  not_found: 'That comment no longer exists.',
  forbidden: 'Only the author or the host can do that.',
  too_many: 'This session has reached its comment limit.',
};

export function commentErrorText(error: CommentError): string {
  return ERROR_TEXT[error];
}

export function threadSummary(thread: CommentThread): string {
  const replies = thread.comments.length - 1;
  const first = thread.comments[0]?.name ?? 'Someone';
  const suffix =
    replies === 0 ? '' : ` · ${String(replies)} ${replies === 1 ? 'reply' : 'replies'}`;
  return `${first}${suffix}${thread.resolved ? ' · resolved' : ''}`;
}
