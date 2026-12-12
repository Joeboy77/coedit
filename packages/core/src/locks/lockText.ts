import type { LockError } from './lockRoom.js';

export function lockErrorText(error: LockError): string {
  switch (error) {
    case 'not_found':
      return 'That lock has already ended.';
    case 'forbidden':
      return 'Only editors can lock lines, and only the person who locked them or the host can release them.';
    case 'too_many':
      return 'This session already has as many locks as it can hold. Release one first.';
    case 'overlaps':
      return 'Some of these lines are already locked.';
    case 'invalid_range':
      return 'Select the lines to lock in a shared file.';
  }
}

export function durationLabel(minutes: number): string {
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${String(hours)} hour${hours === 1 ? '' : 's'}`;
  }
  return `${String(minutes)} minutes`;
}

export function lineSpan(startLine: number, endLine: number): string {
  return startLine === endLine
    ? `line ${String(startLine + 1)}`
    : `lines ${String(startLine + 1)}–${String(endLine + 1)}`;
}

export function lockLabel(owner: string, until: string): string {
  return `Locked by ${owner} until ${until}`;
}
