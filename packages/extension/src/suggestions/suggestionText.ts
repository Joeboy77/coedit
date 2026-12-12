import type { SuggestionError } from '@coedit/core';

export const PREVIEW_LENGTH = 40;

export function suggestionErrorText(error: SuggestionError): string {
  switch (error) {
    case 'not_found':
      return 'That suggestion is no longer open.';
    case 'forbidden':
      return 'Only the host and editors can accept suggestions, and not inside lines someone else locked. Only they or the author can reject one.';
    case 'too_many':
      return 'This session already has as many suggestions as it can hold. Ask the host to accept or reject some first.';
    case 'stale':
      return 'Someone changed that code after the suggestion was made, so it cannot be applied. Reject it and suggest again.';
    case 'invalid_range':
      return 'That suggestion no longer matches the file.';
  }
}

export function snippet(text: string, length = PREVIEW_LENGTH): string {
  const flat = text.replace(/\r?\n/g, '⏎').replace(/\t/g, ' ');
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

export function suggestionLabel(author: string, original: string, insert: string): string {
  return `${author}: ${describeChange(original, insert)}`;
}

export function acceptedText(count: number): string {
  return count === 1 ? 'Accepted 1 suggestion.' : `Accepted ${String(count)} suggestions.`;
}

export function rejectedText(count: number): string {
  return count === 1 ? 'Rejected 1 suggestion.' : `Rejected ${String(count)} suggestions.`;
}
