import { z } from 'zod';

export const CHANGES_CHUNK_BYTES = 1024 * 1024;
export const MAX_SHARED_CHANGES_BYTES = 32 * 1024 * 1024;
export const MAX_CHANGED_FILES = 1_000;
export const CHANGES_ERRORS = ['declined', 'no_repository', 'too_large', 'failed'] as const;
export type ChangesError = (typeof CHANGES_ERRORS)[number];

export const CHANGE_STATUSES = ['modified', 'added', 'deleted'] as const;
export type ChangeStatus = (typeof CHANGE_STATUSES)[number];
export const SKIPPED_REASONS = ['binary', 'large'] as const;
export type SkippedReason = (typeof SKIPPED_REASONS)[number];

const changedFileSchema = z.strictObject({
  path: z.string().min(1).max(4_096),
  status: z.enum(CHANGE_STATUSES),
  original: z.string().nullable(),
  skipped: z.enum(SKIPPED_REASONS).nullable(),
});

export const reviewChangesSchema = z.strictObject({
  branch: z.string().max(255).nullable(),
  files: z.array(changedFileSchema).max(MAX_CHANGED_FILES),
});

export type ChangedFile = z.infer<typeof changedFileSchema>;
export type ReviewChanges = z.infer<typeof reviewChangesSchema>;

const decoder = new TextDecoder('utf-8', { fatal: true });

export function encodeReviewChanges(changes: ReviewChanges): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(reviewChangesSchema.parse(changes)));
}

export function decodeReviewChanges(bytes: Uint8Array): ReviewChanges | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
  const result = reviewChangesSchema.safeParse(parsed);
  return result.success ? result.data : null;
}
