import {
  toAbsoluteIndex,
  type CommentError,
  type CommentThread,
  type Lock,
  type PresenceState,
} from '@coedit/core';
import type * as Y from 'yjs';
import type { LockBand, RemoteMark } from './editor.js';

export interface PersonView {
  readonly userId: string;
  readonly name: string;
  readonly color: number;
  readonly isYou: boolean;
  readonly state: PresenceState | null;
}

export interface ThreadView {
  readonly threadId: string;
  readonly thread: CommentThread;
  readonly line: number | null;
}

export function lineAt(content: string, index: number): number {
  let line = 1;
  for (
    let at = content.indexOf('\n');
    at !== -1 && at < index;
    at = content.indexOf('\n', at + 1)
  ) {
    line += 1;
  }
  return line;
}

export function remoteMarks(
  people: readonly PersonView[],
  fileId: string,
  text: Y.Text,
): RemoteMark[] {
  return people.flatMap((person) => {
    const state = person.state;
    if (person.isYou || state?.fileId !== fileId) {
      return [];
    }
    return state.selections.flatMap((selection) => {
      const anchor = toAbsoluteIndex(text, selection.anchor);
      const head = toAbsoluteIndex(text, selection.head);
      return anchor === null || head === null
        ? []
        : [{ from: anchor, to: head, head, color: person.color, name: person.name }];
    });
  });
}

export function clockTime(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function lockBands(
  locks: readonly Lock[],
  userId: string,
  text: Y.Text,
  colorOf: (userId: string) => number,
): LockBand[] {
  return locks.flatMap((lock) => {
    if (lock.userId === userId) {
      return [];
    }
    const from = toAbsoluteIndex(text, lock.start);
    const to = toAbsoluteIndex(text, lock.end);
    return from === null || to === null || to <= from
      ? []
      : [
          {
            from,
            to,
            color: colorOf(lock.userId),
            label: `Locked by ${lock.name} until ${clockTime(lock.expiresAt)}`,
          },
        ];
  });
}

export function threadsForFile(
  threads: ReadonlyMap<string, CommentThread>,
  fileId: string,
  text: Y.Text,
): ThreadView[] {
  const content = text.toJSON();
  return [...threads]
    .filter(([, thread]) => thread.fileId === fileId)
    .map(([threadId, thread]) => {
      const index = toAbsoluteIndex(text, thread.start);
      return { threadId, thread, line: index === null ? null : lineAt(content, index) };
    })
    .sort((first, second) => {
      if (first.thread.resolved !== second.thread.resolved) {
        return first.thread.resolved ? 1 : -1;
      }
      return (first.line ?? Infinity) - (second.line ?? Infinity);
    });
}

const commentErrors: Readonly<Record<CommentError, string>> = {
  not_found: 'That comment thread no longer exists.',
  forbidden: 'You cannot do that with this comment.',
  too_many: 'This session has too many comments.',
};

export function commentErrorText(error: CommentError): string {
  return commentErrors[error];
}
