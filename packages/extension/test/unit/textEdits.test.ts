import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  applyEdits,
  diffEdits,
  mapEdits,
  mapOffset,
  type TextEdit,
} from '../../src/binding/textEdits.js';

const unit = fc.constantFrom('a', 'b', ' ', 'é', '中', '😀', '😁', '👩‍💻', '\r\n', '\n', '\r');
const text = fc.string({ unit, maxLength: 30 });

function splitsUnit(value: string, offset: number): boolean {
  const before = value.charCodeAt(offset - 1);
  const after = value.charCodeAt(offset);
  return (
    (before === 0x0d && after === 0x0a) ||
    (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)
  );
}

describe('diffEdits', () => {
  it('returns no edits for equal texts', () => {
    expect(diffEdits('same', 'same')).toEqual([]);
  });

  it('describes a replacement in the middle of a line', () => {
    expect(diffEdits('let x = 1;', 'let value = 1;')).toEqual([
      { offset: 4, deleteLength: 1, insertText: 'value' },
    ]);
  });

  it('never splits a surrogate pair', () => {
    const edits = diffEdits('😀', '😁');

    expect(edits).toEqual([{ offset: 0, deleteLength: 2, insertText: '😁' }]);
  });

  it('never splits a CRLF line break', () => {
    const edits = diffEdits('a\r\nb', 'a\rX\nb');

    for (const edit of edits) {
      expect(splitsUnit('a\r\nb', edit.offset)).toBe(false);
      expect(splitsUnit('a\r\nb', edit.offset + edit.deleteLength)).toBe(false);
    }
    expect(applyEdits('a\r\nb', edits)).toBe('a\rX\nb');
  });

  it('produces edits that turn any text into any other text', () => {
    fc.assert(
      fc.property(text, text, (before, after) => {
        expect(applyEdits(before, diffEdits(before, after))).toBe(after);
      }),
      { numRuns: 2_000 },
    );
  });

  it('produces ordered, non-overlapping edits that respect character boundaries', () => {
    fc.assert(
      fc.property(text, text, (before, after) => {
        const edits = diffEdits(before, after);
        let lastEnd = -1;
        for (const edit of edits) {
          expect(edit.offset).toBeGreaterThan(lastEnd);
          expect(splitsUnit(before, edit.offset)).toBe(false);
          expect(splitsUnit(before, edit.offset + edit.deleteLength)).toBe(false);
          lastEnd = edit.offset + edit.deleteLength;
        }
      }),
      { numRuns: 2_000 },
    );
  });
});

describe('mapOffset', () => {
  const insertion: TextEdit[] = [{ offset: 5, deleteLength: 0, insertText: 'abc' }];
  const replacement: TextEdit[] = [{ offset: 5, deleteLength: 4, insertText: 'xy' }];

  it('leaves offsets before an edit alone', () => {
    expect(mapOffset(3, insertion, 'after')).toBe(3);
  });

  it('shifts offsets after an edit by its growth', () => {
    expect(mapOffset(8, insertion, 'before')).toBe(11);
    expect(mapOffset(10, replacement, 'before')).toBe(8);
  });

  it('places an offset at an insertion point according to the bias', () => {
    expect(mapOffset(5, insertion, 'before')).toBe(5);
    expect(mapOffset(5, insertion, 'after')).toBe(8);
  });

  it('moves offsets inside a deleted range to the end of the replacement', () => {
    expect(mapOffset(7, replacement, 'before')).toBe(7);
    expect(mapOffset(5, replacement, 'after')).toBe(7);
  });

  it('keeps the start of a replaced range when biased before', () => {
    expect(mapOffset(5, replacement, 'before')).toBe(5);
  });

  it('accumulates several edits', () => {
    const edits: TextEdit[] = [
      { offset: 1, deleteLength: 0, insertText: 'aa' },
      { offset: 4, deleteLength: 2, insertText: '' },
    ];

    expect(mapOffset(10, edits, 'before')).toBe(10);
  });
});

describe('mapEdits', () => {
  it('places a user insertion after a remote insertion at the same spot', () => {
    const base = 'hello';
    const remote = diffEdits(base, 'heXllo');
    const user: TextEdit[] = [{ offset: 2, deleteLength: 0, insertText: 'Y' }];

    expect(applyEdits('heXllo', mapEdits(user, remote))).toBe('heXYllo');
  });

  it('keeps remote insertions at the edges of a user deletion', () => {
    const base = 'abcdef';
    const remoteResult = 'ab[cd]ef';
    const user: TextEdit[] = [{ offset: 2, deleteLength: 2, insertText: '' }];

    expect(applyEdits(remoteResult, mapEdits(user, diffEdits(base, remoteResult)))).toBe('ab[]ef');
  });

  it('shifts user edits past remote edits earlier in the text', () => {
    const base = 'one two';
    const remoteResult = 'zero one two';
    const user: TextEdit[] = [{ offset: 4, deleteLength: 3, insertText: '2' }];

    expect(applyEdits(remoteResult, mapEdits(user, diffEdits(base, remoteResult)))).toBe(
      'zero one 2',
    );
  });
});
