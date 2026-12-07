import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { MergedFile, ReturnChange } from '../../src/host/returnMerge.js';
import {
  listPeople,
  MAX_LISTED_FILES,
  reviewDetail,
  reviewHeadline,
} from '../../src/ui/returnReviewText.js';

function file(path: string, change: ReturnChange): MergedFile {
  return { fileId: path, path, doc: new Y.Doc(), disk: '', merged: '', change };
}

const summary = { changedFiles: 5, guestFiles: 4, bothFiles: 1, changes: 37 };

describe('return review text', () => {
  it('names the people who made changes', () => {
    expect(listPeople([])).toBe('Guests');
    expect(listPeople(['Kofi'])).toBe('Kofi');
    expect(listPeople(['Kofi', 'Ama'])).toBe('Kofi and Ama');
    expect(listPeople(['Kofi', 'Ama', 'Esi'])).toBe('Kofi, Ama and Esi');
  });

  it('summarises the changes in one line', () => {
    expect(reviewHeadline(summary, ['Kofi', 'Ama'])).toBe(
      'Kofi and Ama made 37 changes in 5 files while you were away. Apply them to your disk?',
    );
    expect(reviewHeadline({ changedFiles: 1, guestFiles: 1, bothFiles: 0, changes: 0 }, [])).toBe(
      'Guests made changes in 1 file while you were away. Apply them to your disk?',
    );
    expect(reviewHeadline({ ...summary, changes: 1 }, ['Kofi'])).toContain('1 change in');
  });

  it('lists files, marks merges and explains cancelling', () => {
    const detail = reviewDetail(summary, [file('src/b.ts', 'both'), file('src/a.ts', 'guests')]);
    expect(detail.split('\n').slice(0, 2)).toEqual([
      'src/a.ts',
      'src/b.ts (merged with your changes)',
    ]);
    expect(detail).toContain('1 file also changed on your disk. CoEdit kept both sets of changes.');
    expect(detail).toContain('Cancel keeps the room running');
    const many = Array.from({ length: MAX_LISTED_FILES + 2 }, (_, index) =>
      file(`f${String(index).padStart(2, '0')}.ts`, 'guests'),
    );
    const long = reviewDetail({ ...summary, bothFiles: 0 }, many);
    expect(long).toContain('and 2 more files');
    expect(long).not.toContain('also changed on your disk');
  });
});
