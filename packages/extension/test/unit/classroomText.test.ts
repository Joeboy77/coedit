import { describe, expect, it } from 'vitest';
import { interviewTimerText } from '@coedit/core';
import {
  folderName,
  interviewSummary,
  safeRelativePath,
} from '../../src/classroom/classroomText.js';
import { describePerson, type Person } from '../../src/presence/person.js';

describe('classroom text', () => {
  it('names collected folders safely and uniquely', () => {
    expect(folderName('Ama Mensah', new Set())).toBe('Ama Mensah');
    expect(folderName('a/b:c\u0007', new Set())).toBe('a-b-c-');
    expect(folderName('..hidden', new Set())).toBe('hidden');
    expect(folderName('   ', new Set())).toBe('student');
    expect(folderName('Ama', new Set(['ama', 'ama (2)']))).toBe('Ama (3)');
  });

  it('accepts only plain relative paths', () => {
    expect(safeRelativePath('src/app.py')).toBe('src/app.py');
    for (const bad of ['', '/etc/passwd', 'a/../b', './a', 'a//b', 'c:\\x', 'a\u0000b']) {
      expect(safeRelativePath(bad)).toBeNull();
    }
  });

  it('shows the interview clock', () => {
    const base = { startedAt: 0, durationMs: 30 * 60_000, endedAt: null };
    expect(interviewTimerText(base, 60_000)).toBe('Interview 29:00 left');
    expect(interviewTimerText(base, 31 * 60_000)).toBe('Interview over by 01:00');
    expect(interviewTimerText({ ...base, durationMs: null }, 90_000)).toBe('Interview 01:30');
    expect(interviewTimerText({ ...base, endedAt: 600_000 }, 9_999_999)).toBe(
      'Interview ended after 10:00',
    );
  });

  it('writes a summary with people, changed files and private notes', () => {
    const summary = interviewSummary({
      title: 'Interview',
      interview: { startedAt: 0, durationMs: 45 * 60_000, endedAt: 40 * 60_000 },
      now: 50 * 60_000,
      participants: ['Kofi'],
      changes: new Map([
        ['src/b.ts', new Set(['Kofi'])],
        ['src/a.ts', new Set(['Kofi', 'Host'])],
      ]),
      notes: 'Strong on tests.',
      formatTime: (at) => `t${String(at)}`,
    });
    expect(summary).toContain('- Length: 40:00 of 45:00 planned');
    expect(summary).toContain('- Kofi');
    expect(summary.indexOf('src/a.ts: Host, Kofi')).toBeLessThan(summary.indexOf('src/b.ts'));
    expect(summary).toContain('Strong on tests.');
    const empty = interviewSummary({
      title: 'Interview',
      interview: { startedAt: 0, durationMs: null, endedAt: null },
      now: 1_000,
      participants: [],
      changes: new Map(),
      notes: '  ',
      formatTime: String,
    });
    expect(empty).toContain('Nobody else joined.');
    expect(empty).toContain('No shared file was changed.');
    expect(empty).toContain('_No notes._');
    expect(empty).toContain('- Ended: 1000');
  });

  it('shows a raised hand next to a participant', () => {
    const person: Person = {
      userId: 'u',
      name: 'Ama',
      colorIndex: 0,
      role: 'viewer',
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
      handRaised: true,
      followedByYou: false,
      followsYou: false,
    };
    expect(describePerson(person)).toContain('✋ hand raised');
  });
});
