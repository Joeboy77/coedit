import { MAX_CHANGED_FILES, type ChangedFile, type ReviewChanges } from '@coedit/core';

export type ReviewableKind = 'text' | 'binary';

export interface WorkingChange {
  readonly path: string;
  readonly exists: boolean;
}

export interface CollectInput {
  readonly branch: string | null;
  readonly changes: readonly WorkingChange[];
  readonly reviewable: (path: string, exists: boolean) => ReviewableKind | null;
  readonly readOriginal: (path: string) => Promise<Uint8Array | null>;
  readonly textLimit: number;
  readonly mask: (text: string) => string;
}

const decoder = new TextDecoder('utf-8', { fatal: true });

function decodeText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) {
    return null;
  }
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

async function describe(input: CollectInput, change: WorkingChange): Promise<ChangedFile | null> {
  const kind = input.reviewable(change.path, change.exists);
  if (kind === null) {
    return null;
  }
  const bytes = await input.readOriginal(change.path);
  if (bytes === null && !change.exists) {
    return null;
  }
  const status = bytes === null ? 'added' : change.exists ? 'modified' : 'deleted';
  const base = { path: change.path, status } as const;
  if (bytes === null) {
    return { ...base, original: null, skipped: kind === 'binary' ? 'binary' : null };
  }
  if (bytes.length > input.textLimit) {
    return { ...base, original: null, skipped: 'large' };
  }
  const text = kind === 'binary' ? null : decodeText(bytes);
  if (text === null) {
    return { ...base, original: null, skipped: 'binary' };
  }
  return { ...base, original: input.mask(text), skipped: null };
}

export async function collectChanges(input: CollectInput): Promise<ReviewChanges> {
  const byPath = new Map<string, WorkingChange>();
  for (const change of input.changes) {
    byPath.set(change.path, change);
  }
  const ordered = [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path));
  const files: ChangedFile[] = [];
  for (const change of ordered) {
    if (files.length >= MAX_CHANGED_FILES) {
      break;
    }
    const described = await describe(input, change);
    if (described !== null) {
      files.push(described);
    }
  }
  return { branch: input.branch, files };
}
