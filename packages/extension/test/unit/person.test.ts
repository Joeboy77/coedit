import { describe, expect, it } from 'vitest';
import {
  contextValueOf,
  describePerson,
  isTyping,
  type Person,
} from '../../src/presence/person.js';
import { NAME_LABEL_MS } from '../../src/presence/remoteMarks.js';

const base: Person = {
  userId: 'u',
  name: 'Ada',
  colorIndex: 0,
  role: 'editor',
  isSelf: false,
  filePath: 'src/app.ts',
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

describe('describePerson', () => {
  it.each<[Partial<Person>, string]>([
    [{ isSelf: true, role: 'host' }, 'you · host'],
    [{ isSelf: true }, 'you'],
    [{ isSelf: true, rttMs: 42.4 }, 'you · 42 ms'],
    [{}, 'in src/app.ts'],
    [{ filePath: null }, 'elsewhere'],
    [{ role: 'host', typing: true }, 'host · in src/app.ts · typing'],
    [{ role: 'viewer', filePath: null }, 'viewer · elsewhere'],
    [{ role: 'viewer', suggesting: true }, 'suggesting · in src/app.ts'],
    [{ canRun: true }, 'can run · in src/app.ts'],
    [{ canDebug: true, canType: true }, 'can use terminal · can debug · in src/app.ts'],
    [{ role: 'host', canDebug: true }, 'host · in src/app.ts'],
    [{ isAi: true, typing: true }, 'AI, run by the host · in src/app.ts · typing'],
    [{ followedByYou: true, typing: true }, 'in src/app.ts · you follow · typing'],
    [{ followsYou: true }, 'in src/app.ts · follows you'],
    [{ role: 'host', canRun: true, isSelf: true }, 'you · host'],
    [
      { github: { login: 'ada-l', avatarUrl: 'https://a.example.com/a' } },
      '✓ ada-l · in src/app.ts',
    ],
  ])('describes %j as %j', (overrides, expected) => {
    expect(describePerson({ ...base, ...overrides })).toBe(expected);
  });
});

describe('contextValueOf', () => {
  it('names the role and whether the person can run commands', () => {
    expect(contextValueOf({ ...base, isSelf: true })).toBe('coedit.self');
    expect(contextValueOf(base)).toBe('coedit.participant.editor');
    expect(contextValueOf({ ...base, role: 'viewer', canRun: true })).toBe(
      'coedit.participant.viewer.runner',
    );
    expect(contextValueOf({ ...base, role: 'viewer', suggesting: true })).toBe(
      'coedit.participant.suggester',
    );
    expect(contextValueOf({ ...base, canRun: true, canType: true, canDebug: true })).toBe(
      'coedit.participant.editor.runner.terminal.debugger',
    );
    expect(contextValueOf({ ...base, isAi: true })).toBe('coedit.ai');
  });
});

describe('isTyping', () => {
  it('is true only within the label window', () => {
    expect(isTyping(null, 0)).toBe(false);
    expect(isTyping(100, 100 + NAME_LABEL_MS - 1)).toBe(true);
    expect(isTyping(100, 100 + NAME_LABEL_MS)).toBe(false);
  });
});
