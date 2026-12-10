import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { insertedRanges } from '../../src/files/sharedTexts.js';
import { badgeFor } from '../../src/presence/badgeText.js';
import { describePerson, type Person } from '../../src/presence/person.js';
import { qualityOf, rttWorthSharing } from '../../src/session/connectionQuality.js';

const person: Person = {
  userId: 'u',
  name: 'Ama',
  colorIndex: 0,
  role: 'editor',
  isSelf: false,
  filePath: 'a.ts',
  typing: false,
  github: null,
  rttMs: null,
  canRun: false,
  canType: false,
  canDebug: false,
  isAi: false,
  suggesting: false,
  handRaised: false,
  followedByYou: false,
  followsYou: false,
};

describe('connection quality', () => {
  it('grades round trips and describes slow ones', () => {
    expect([40, 149, 150, 399, 400].map(qualityOf)).toEqual([
      'good',
      'good',
      'fair',
      'fair',
      'poor',
    ]);
    expect(describePerson({ ...person, rttMs: 42.4 })).toBe('in a.ts · 42 ms');
    expect(describePerson({ ...person, rttMs: 220 })).toBe('in a.ts · 220 ms, fair connection');
    expect(describePerson({ ...person, rttMs: 900 })).toBe('in a.ts · 900 ms, slow connection');
  });

  it('shares a new round trip only when it changes noticeably', () => {
    expect(rttWorthSharing(null, 40)).toBe(true);
    expect(rttWorthSharing(40, null)).toBe(true);
    expect(rttWorthSharing(null, null)).toBe(false);
    expect(rttWorthSharing(40, 55)).toBe(false);
    expect(rttWorthSharing(40, 70)).toBe(true);
    expect(rttWorthSharing(400, 430)).toBe(false);
    expect(rttWorthSharing(400, 500)).toBe(true);
  });
});

describe('file badges', () => {
  it('shows an initial for one person and a count for several', () => {
    expect(badgeFor([])).toBeNull();
    expect(badgeFor(['ama'])).toEqual({ badge: 'A', tooltip: 'Open by ama' });
    expect(badgeFor(['  👩🏽‍💻 dev'])?.badge).toBe('👩🏽‍💻');
    expect(badgeFor([''])?.badge).toBe('?');
    expect(badgeFor(['Kofi', 'Ama'])).toEqual({ badge: '2', tooltip: 'Open by Ama and Kofi' });
    expect(badgeFor(['Kofi', 'Ama', 'Esi'])?.tooltip).toBe('Open by Ama, Esi and Kofi');
    expect(badgeFor(Array.from({ length: 120 }, (_, index) => `p${String(index)}`))?.badge).toBe(
      '99',
    );
  });
});

describe('insertedRanges', () => {
  it('reports where text was inserted after the change', () => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, 'hello world');
    let ranges: ReturnType<typeof insertedRanges> = [];
    text.observe((event) => {
      ranges = insertedRanges(event.delta);
    });
    doc.transact(() => {
      text.insert(11, '!');
      text.delete(0, 1);
      text.insert(0, 'J');
    });
    expect(ranges).toEqual([
      { index: 0, length: 1 },
      { index: 11, length: 1 },
    ]);
  });
});
