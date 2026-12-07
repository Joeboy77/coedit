import type { Participant, PresenceState } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { toAbsoluteIndex, toRelativePosition } from '../../src/presence/positions.js';
import { NAME_LABEL_MS, nextLabelExpiry, remoteMarksFor } from '../../src/presence/remoteMarks.js';

function sharedText(content: string): Y.Text {
  const doc = new Y.Doc();
  const text = doc.getText('content');
  text.insert(0, content);
  return text;
}

function participant(
  userId: string,
  text: Y.Text,
  ranges: readonly (readonly [number, number])[],
  overrides: Partial<PresenceState> = {},
): Participant {
  return {
    userId,
    clientId: userId.length,
    state: {
      user: { id: userId, name: userId.toUpperCase() },
      fileId: 'file',
      selections: ranges.map(([anchor, head]) => ({
        anchor: toRelativePosition(text, anchor),
        head: toRelativePosition(text, head),
      })),
      visible: null,
      following: null,
      typingAt: null,
      ...overrides,
    },
  };
}

describe('relative positions', () => {
  it('round-trip and follow concurrent inserts', () => {
    const text = sharedText('hello world');
    const position = toRelativePosition(text, 6);
    expect(toAbsoluteIndex(text, position)).toBe(6);
    text.insert(0, '>> ');
    expect(toAbsoluteIndex(text, position)).toBe(9);
  });

  it('clamps out of range offsets', () => {
    const text = sharedText('abc');
    expect(toAbsoluteIndex(text, toRelativePosition(text, 99))).toBe(3);
    expect(toAbsoluteIndex(text, toRelativePosition(text, -4))).toBe(0);
  });

  it('ignores positions from another text', () => {
    const text = sharedText('abc');
    const other = sharedText('xyz');
    expect(toAbsoluteIndex(text, toRelativePosition(other, 1))).toBeNull();
  });
});

describe('remoteMarksFor', () => {
  it('turns selections into cursors and ordered ranges', () => {
    const text = sharedText('0123456789');
    const marks = remoteMarksFor(
      [
        participant('ann', text, [
          [7, 2],
          [5, 5],
        ]),
      ],
      'file',
      text,
      new Map([['ann', 4]]),
      0,
    );
    expect(marks).toEqual([
      {
        userId: 'ann',
        name: 'ANN',
        colorIndex: 4,
        cursors: [2, 5],
        selections: [{ start: 2, end: 7 }],
        showLabel: false,
      },
    ]);
  });

  it('skips participants in other files', () => {
    const text = sharedText('abc');
    const marks = remoteMarksFor(
      [
        participant('bob', text, [[1, 1]], { fileId: 'other' }),
        participant('cy', text, [[0, 0]], { fileId: null }),
      ],
      'file',
      text,
      new Map(),
      0,
    );
    expect(marks).toEqual([]);
  });

  it('shows the name label only while recently typing', () => {
    const text = sharedText('abc');
    const typing = participant('dee', text, [[1, 1]], { typingAt: 1_000 });
    const at = (now: number) =>
      remoteMarksFor([typing], 'file', text, new Map(), now)[0]?.showLabel;
    expect(at(1_000)).toBe(true);
    expect(at(1_000 + NAME_LABEL_MS - 1)).toBe(true);
    expect(at(1_000 + NAME_LABEL_MS)).toBe(false);
  });
});

describe('nextLabelExpiry', () => {
  it('returns the earliest label to expire', () => {
    const text = sharedText('abc');
    const people = [
      participant('a', text, [], { typingAt: 500 }),
      participant('b', text, [], { typingAt: 100 }),
      participant('c', text, []),
    ];
    expect(nextLabelExpiry(people, 1_000)).toBe(100 + NAME_LABEL_MS);
    expect(nextLabelExpiry(people, 100 + NAME_LABEL_MS)).toBe(500 + NAME_LABEL_MS);
    expect(nextLabelExpiry(people, 10_000)).toBeNull();
  });
});
