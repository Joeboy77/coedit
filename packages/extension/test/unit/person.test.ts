import { describe, expect, it } from 'vitest';
import { describePerson, isTyping, type Person } from '../../src/presence/person.js';
import { NAME_LABEL_MS } from '../../src/presence/remoteMarks.js';

const base: Person = {
  userId: 'u',
  name: 'Ada',
  colorIndex: 0,
  role: 'editor',
  isSelf: false,
  inSharedFile: true,
  typing: false,
  github: null,
};

describe('describePerson', () => {
  it.each<[Partial<Person>, string]>([
    [{ isSelf: true, role: 'host' }, 'you · host'],
    [{ isSelf: true }, 'you'],
    [{}, 'in the shared file'],
    [{ inSharedFile: false }, 'elsewhere'],
    [{ role: 'host', typing: true }, 'host · in the shared file · typing'],
    [{ role: 'viewer', inSharedFile: false }, 'viewer · elsewhere'],
    [
      { github: { login: 'ada-l', avatarUrl: 'https://a.example.com/a' } },
      '✓ ada-l · in the shared file',
    ],
  ])('describes %j as %j', (overrides, expected) => {
    expect(describePerson({ ...base, ...overrides })).toBe(expected);
  });
});

describe('isTyping', () => {
  it('is true only within the label window', () => {
    expect(isTyping(null, 0)).toBe(false);
    expect(isTyping(100, 100 + NAME_LABEL_MS - 1)).toBe(true);
    expect(isTyping(100, 100 + NAME_LABEL_MS)).toBe(false);
  });
});
