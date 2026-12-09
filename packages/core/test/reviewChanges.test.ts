import { describe, expect, it } from 'vitest';
import { decodeFilePayload, encodeFilePayload } from '../src/files/fileMessages.js';
import {
  CHANGES_CHUNK_BYTES,
  decodeReviewChanges,
  encodeReviewChanges,
  MAX_CHANGED_FILES,
  type ReviewChanges,
} from '../src/review/reviewChanges.js';

const CHANGES: ReviewChanges = {
  branch: 'feature/login',
  files: [
    { path: 'src/app.ts', status: 'modified', original: 'const a = 1;\n', skipped: null },
    { path: 'src/new.ts', status: 'added', original: null, skipped: null },
    { path: 'logo.png', status: 'modified', original: null, skipped: 'binary' },
  ],
};

describe('review changes', () => {
  it('round-trip a bundle of changed files', () => {
    expect(decodeReviewChanges(encodeReviewChanges(CHANGES))).toEqual(CHANGES);
  });

  it('reject bytes that are not a valid bundle', () => {
    expect(decodeReviewChanges(new Uint8Array([0xff, 0xfe]))).toBeNull();
    expect(decodeReviewChanges(new TextEncoder().encode('{"files":[]}'))).toBeNull();
    const tooMany = {
      branch: null,
      files: Array.from({ length: MAX_CHANGED_FILES + 1 }, (_, index) => ({
        path: `f${String(index)}`,
        status: 'added',
        original: null,
        skipped: null,
      })),
    };
    expect(decodeReviewChanges(new TextEncoder().encode(JSON.stringify(tooMany)))).toBeNull();
    expect(() =>
      encodeReviewChanges({
        branch: null,
        files: [{ path: '', status: 'added', original: null, skipped: null }],
      }),
    ).toThrow();
  });

  it('validate change requests and chunked answers', () => {
    const request = encodeFilePayload('changes-request', { requestId: 'r1' });
    expect(decodeFilePayload('changes-request', request)).toEqual({ requestId: 'r1' });
    const chunk = { requestId: 'r1', ok: true as const, index: 0, total: 1, data: 'AAAA' };
    expect(decodeFilePayload('changes-data', encodeFilePayload('changes-data', chunk))).toEqual(
      chunk,
    );
    const failure = { requestId: 'r1', ok: false as const, error: 'declined' as const };
    expect(decodeFilePayload('changes-data', encodeFilePayload('changes-data', failure))).toEqual(
      failure,
    );
    const oversized = JSON.stringify({
      ...chunk,
      data: 'A'.repeat(Math.ceil(CHANGES_CHUNK_BYTES / 3) * 4 + 4),
    });
    expect(decodeFilePayload('changes-data', new TextEncoder().encode(oversized))).toBeNull();
    const unknownError = JSON.stringify({ requestId: 'r1', ok: false, error: 'nope' });
    expect(decodeFilePayload('changes-data', new TextEncoder().encode(unknownError))).toBeNull();
  });
});
