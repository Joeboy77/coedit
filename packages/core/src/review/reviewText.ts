import type { ChangedFile, ReviewChanges } from './reviewChanges.js';

export interface ReviewPair {
  readonly path: string;
  readonly original: string;
  readonly currentIsLive: boolean;
}

export function reviewPairs(changes: ReviewChanges): ReviewPair[] {
  return changes.files
    .filter((file) => file.skipped === null)
    .map((file) => ({
      path: file.path,
      original: file.original ?? '',
      currentIsLive: file.status !== 'deleted',
    }));
}

function count(files: readonly ChangedFile[], noun: string): string {
  return `${String(files.length)} ${noun}${files.length === 1 ? '' : 's'}`;
}

export function skippedSummary(changes: ReviewChanges): string | null {
  const skipped = changes.files.filter((file) => file.skipped !== null);
  if (skipped.length === 0) {
    return null;
  }
  const binary = skipped.filter((file) => file.skipped === 'binary');
  const large = skipped.filter((file) => file.skipped === 'large');
  const parts = [
    ...(binary.length > 0 ? [count(binary, 'binary file')] : []),
    ...(large.length > 0 ? [count(large, 'large file')] : []),
  ];
  return `Not shown: ${parts.join(' and ')} (${skipped.map((file) => file.path).join(', ')}).`;
}

export function reviewTitle(hostName: string, changes: ReviewChanges): string {
  return changes.branch === null
    ? `Changes by ${hostName}`
    : `Changes by ${hostName} on ${changes.branch}`;
}
