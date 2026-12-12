import {
  describeFileChange,
  suggestionRange,
  type AiError,
  type AiFileChange,
  type AiState,
  toAbsoluteIndex,
  type CommentError,
  type FileDraft,
  type Suggestion,
  type SuggestionError,
  type CommentThread,
  type Lock,
  type PresenceState,
} from '@coedit/core';
import type * as Y from 'yjs';
import type { LockBand, RemoteMark, SuggestionMark } from './editor.js';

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

export interface SuggestionView {
  readonly id: string;
  readonly suggestion: Suggestion;
  readonly from: number;
  readonly to: number;
  readonly stale: boolean;
}

export function suggestionsForFile(
  suggestions: ReadonlyMap<string, Suggestion>,
  fileId: string,
  text: Y.Text,
): SuggestionView[] {
  const content = text.toJSON();
  return [...suggestions]
    .filter(([, suggestion]) => suggestion.fileId === fileId)
    .flatMap(([id, suggestion]) => {
      const range = suggestionRange(text, suggestion);
      return range === null
        ? []
        : [
            {
              id,
              suggestion,
              from: range.from,
              to: range.to,
              stale: content.slice(range.from, range.to) !== suggestion.original,
            },
          ];
    })
    .sort((first, second) => first.from - second.from);
}

export function suggestionMarks(
  views: readonly SuggestionView[],
  colorOf: (userId: string) => number,
): SuggestionMark[] {
  return views.map((view) => ({
    from: view.from,
    to: view.to,
    insert: view.suggestion.insert,
    color: colorOf(view.suggestion.authorId),
    label: `${view.suggestion.name} suggests this${view.stale ? ' (out of date)' : ''}`,
    own: false,
  }));
}

export function ownSuggestionMarks(draft: FileDraft): SuggestionMark[] {
  let shift = 0;
  return draft.resolved().map((hunk) => {
    const from = hunk.from + shift;
    shift += hunk.insert.length - (hunk.to - hunk.from);
    return {
      from,
      to: from + hunk.insert.length,
      insert: hunk.insert,
      color: 0,
      label: 'Your suggestion, waiting for review',
      own: true,
    };
  });
}

function snippet(text: string, length = 40): string {
  const flat = text.replace(/\r?\n/g, '⏎');
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
}

export function describeChange(original: string, insert: string): string {
  if (original === '') {
    return `Add “${snippet(insert)}”`;
  }
  if (insert === '') {
    return `Delete “${snippet(original)}”`;
  }
  return `Replace “${snippet(original)}” with “${snippet(insert)}”`;
}

const suggestionErrors: Readonly<Record<SuggestionError, string>> = {
  not_found: 'That suggestion is no longer open.',
  forbidden:
    'Only the host and editors can accept suggestions, and not inside lines someone else locked.',
  too_many: 'This session has too many suggestions waiting.',
  stale: 'The code changed since this was suggested, so it can only be rejected.',
  invalid_range: 'That suggestion no longer matches the file.',
};

export function suggestionErrorText(error: SuggestionError): string {
  return suggestionErrors[error];
}

const aiErrors: Readonly<Record<AiError, string>> = {
  no_ai: 'There is no AI in this session.',
  forbidden: 'The host has not allowed you to do that.',
  busy: 'The AI is still working on your last request.',
  rate_limited: 'You have asked the AI a lot in the last hour. Try again later.',
  too_long: 'That request is too long or empty.',
  failed: 'That did not work. The AI chat says why.',
  not_found: 'That change was already accepted or declined.',
};

export function aiErrorText(error: AiError): string {
  return aiErrors[error];
}

export function aiBannerText(state: AiState): string {
  return `${state.name} is in this session. It sees only what people ask it about in shared files, never protected files. ${state.direct ? 'Its changes are applied directly.' : 'Its changes arrive as suggestions.'}`;
}

export interface AiFileView {
  readonly id: string;
  readonly label: string;
  readonly preview: string;
}

export function aiFileViews(files: ReadonlyMap<string, AiFileChange>, limit = 600): AiFileView[] {
  return [...files]
    .sort(([, left], [, right]) => left.at - right.at)
    .map(([id, change]) => {
      const label = describeFileChange(change);
      const content = change.content ?? '';
      return {
        id,
        label: label.charAt(0).toUpperCase() + label.slice(1),
        preview: content.length > limit ? `${content.slice(0, limit)}\n…` : content,
      };
    });
}
