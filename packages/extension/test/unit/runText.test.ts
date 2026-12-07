import { RUN_STATES, type RunCommand } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import {
  commandDetail,
  describeRunRequest,
  grantWarning,
  RUN_CHOICES,
  runAnswerFor,
  stateLine,
  toTerminal,
} from '../../src/run/runText.js';

const command: RunCommand = {
  label: 'npm run start',
  command: 'npm run start',
  cwd: '',
  source: 'npm',
  state: 'idle',
  startedBy: null,
};

describe('run text', () => {
  it('describes a run request with the exact command', () => {
    expect(
      describeRunRequest({ userId: 'u', name: 'Kofi', label: 'start', command: 'npm start' }),
    ).toBe('Kofi wants to run “start” on your computer: npm start');
  });

  it('maps prompt choices to answers', () => {
    expect(runAnswerFor(RUN_CHOICES.once)).toBe('once');
    expect(runAnswerFor(RUN_CHOICES.always)).toBe('always');
    expect(runAnswerFor(RUN_CHOICES.deny)).toBe('deny');
    expect(runAnswerFor(undefined)).toBeNull();
  });

  it('warns plainly that editors who can run could print secrets', () => {
    const editor = grantWarning('Kofi', true);
    expect(editor).toContain(
      'Kofi can also edit code, so they could write code that prints your secrets.',
    );
    expect(editor).toContain('masking is not a security boundary');
    expect(grantWarning('Ama', false)).not.toContain('edit code');
  });

  it('has a line for every run state', () => {
    for (const state of RUN_STATES) {
      expect(stateLine(state, 0, null).length).toBeGreaterThan(0);
    }
    expect(stateLine('running', null, 'Kofi')).toBe('Started by Kofi');
    expect(stateLine('exited', 2, null)).toBe('Finished with exit code 2');
    expect(stateLine('exited', null, null)).toBe('Finished with exit code unknown');
  });

  it('describes a command in the picker', () => {
    expect(commandDetail(command, null)).toBe('');
    expect(commandDetail({ ...command, state: 'running' }, 'Kofi')).toBe(
      'Running, started by Kofi',
    );
    expect(commandDetail({ ...command, state: 'running' }, null)).toBe('Running');
    expect(commandDetail({ ...command, state: 'failed' }, null)).toBe('Could not start');
  });

  it('uses terminal line endings', () => {
    expect(toTerminal('a\nb\r\nc')).toBe('a\r\nb\r\nc');
  });
});
