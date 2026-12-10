import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contextValueOf, type Person } from '../../src/presence/person.js';
import {
  debugAccessText,
  debugErrorText,
  debugStatusText,
  debugGrantWarning,
} from '../../src/debug/debugText.js';
import { DEBUG_ERRORS, type DebugState } from '@coedit/core';

interface MenuItem {
  readonly command: string;
  readonly when?: string;
}

const manifest = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { contributes: { menus: Record<string, MenuItem[]> } };

const participantMenu = manifest.contributes.menus['view/item/context'] ?? [];

function patternOf(command: string): RegExp {
  const item = participantMenu.find(
    (entry) => entry.command === command && entry.when?.includes('coedit.participants') === true,
  );
  const match = /viewItem =~ \/(.+)\/$/.exec(item?.when ?? '');
  if (match?.[1] === undefined) {
    throw new Error(`No participant menu for ${command}`);
  }
  return new RegExp(match[1]);
}

const base: Person = {
  userId: 'u',
  name: 'Ada',
  colorIndex: 0,
  role: 'editor',
  isSelf: false,
  filePath: null,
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

function offered(person: Partial<Person>): string[] {
  const value = contextValueOf({ ...base, ...person });
  return [
    'coedit.allowRun',
    'coedit.disallowRun',
    'coedit.allowTerminal',
    'coedit.disallowTerminal',
    'coedit.allowDebugging',
    'coedit.disallowDebugging',
  ].filter((command) => patternOf(command).test(value));
}

describe('participant menus with debugging', () => {
  it('offers to allow debugging only to people who cannot debug yet', () => {
    expect(offered({})).toEqual([
      'coedit.allowRun',
      'coedit.allowTerminal',
      'coedit.allowDebugging',
    ]);
    expect(offered({ canDebug: true })).toEqual([
      'coedit.allowRun',
      'coedit.allowTerminal',
      'coedit.disallowDebugging',
    ]);
  });

  it('keeps the run and terminal choices right for people who can debug', () => {
    expect(offered({ canRun: true, canType: true, canDebug: true })).toEqual([
      'coedit.disallowRun',
      'coedit.disallowTerminal',
      'coedit.disallowDebugging',
    ]);
    expect(offered({ role: 'viewer', canDebug: true })).toEqual([
      'coedit.allowRun',
      'coedit.disallowDebugging',
    ]);
    expect(offered({ role: 'viewer', suggesting: true })).toEqual(['coedit.allowDebugging']);
  });
});

describe('debug text', () => {
  it('explains every error and state', () => {
    for (const error of DEBUG_ERRORS) {
      expect(debugErrorText(error).length).toBeGreaterThan(10);
    }
    const state = { status: 'stopped', reason: 'breakpoint' } as DebugState;
    expect(debugStatusText(state)).toBe('Paused on breakpoint');
    expect(debugStatusText({ ...state, reason: null })).toBe('Paused');
    expect(debugStatusText({ ...state, status: 'running' })).toBe('Running');
    expect(debugAccessText(true)).toContain('step');
    expect(debugGrantWarning('Ama')).toContain('Ama');
  });
});
