import type { MergedFile, ReturnSummary } from '../host/returnMerge.js';

export const REVIEW_CHOICES = {
  apply: 'Apply Changes',
  review: 'Review Changes',
  later: 'Not Now',
} as const;

export const MAX_LISTED_FILES = 10;

function plural(count: number, word: string): string {
  return `${String(count)} ${word}${count === 1 ? '' : 's'}`;
}

export function listPeople(names: readonly string[]): string {
  if (names.length === 0) {
    return 'Guests';
  }
  if (names.length === 1) {
    return names[0] ?? 'Guests';
  }
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] ?? ''}`;
}

export function reviewHeadline(summary: ReturnSummary, people: readonly string[]): string {
  const changes = summary.changes > 0 ? `${plural(summary.changes, 'change')} in ` : 'changes in ';
  return `${listPeople(people)} made ${changes}${plural(summary.changedFiles, 'file')} while you were away. Apply them to your disk?`;
}

export function reviewDetail(summary: ReturnSummary, files: readonly MergedFile[]): string {
  const sorted = [...files].sort((left, right) => left.path.localeCompare(right.path));
  const lines = sorted
    .slice(0, MAX_LISTED_FILES)
    .map((file) => `${file.path}${file.change === 'both' ? ' (merged with your changes)' : ''}`);
  if (sorted.length > MAX_LISTED_FILES) {
    lines.push(`and ${plural(sorted.length - MAX_LISTED_FILES, 'more file')}`);
  }
  const merged =
    summary.bothFiles > 0
      ? `\n\n${plural(summary.bothFiles, 'file')} also changed on your disk. CoEdit kept both sets of changes.`
      : '';
  return `${lines.join('\n')}${merged}\n\nCancel keeps the room running for your guests and changes nothing on disk.`;
}
