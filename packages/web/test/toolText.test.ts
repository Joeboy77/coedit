import { ERROR_MIME, STDERR_MIME, STDOUT_MIME } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import {
  appendCapped,
  bestItem,
  cellRunErrorText,
  failureLine,
  outputView,
  portLabel,
  stripAnsi,
  terminalNotice,
} from '../src/tools/toolText.js';

describe('tool text', () => {
  it('removes terminal colours and titles but keeps the words', () => {
    expect(stripAnsi('\u001b[31mred\u001b[0m \u001b]0;title\u0007ok\r\n')).toBe('red ok\r\n');
  });

  it('keeps only the newest output, from the start of a line', () => {
    expect(appendCapped('one\n', 'two\n', 100)).toBe('one\ntwo\n');
    expect(appendCapped('first line\nsecond\n', 'third\n', 15)).toBe('second\nthird\n');
    expect(appendCapped('', 'x'.repeat(30), 10)).toBe('x'.repeat(10));
  });

  it('labels ports and test failures', () => {
    expect(portLabel({ port: 3000, label: '' })).toBe('Port 3000');
    expect(portLabel({ port: 3000, label: 'Site' })).toBe('Site (3000)');
    const failure = { name: 'adds', suite: '', message: '', fileId: 'f', line: 4 };
    expect(failureLine(failure, 'a.test.ts')).toBe('a.test.ts:5');
    expect(failureLine({ ...failure, line: null }, 'a.test.ts')).toBe('a.test.ts');
    expect(failureLine(failure, null)).toBe('Not in a shared file');
  });

  it('explains why cells or the terminal are not available', () => {
    expect(cellRunErrorText('forbidden')).toContain('Allow Running Commands');
    expect(cellRunErrorText('host_away')).toContain('away');
    expect(terminalNotice(true, true)).toContain('paused');
    expect(terminalNotice(true, false)).toContain('host’s shell');
    expect(terminalNotice(false, false)).toContain('watch');
  });

  it('shows cell outputs as text and points to VS Code for the rest', () => {
    expect(outputView({ mime: STDOUT_MIME, text: '\u001b[1mhi' })).toEqual({
      kind: 'stdout',
      text: 'hi',
    });
    expect(outputView({ mime: STDERR_MIME, text: 'no' }).kind).toBe('stderr');
    expect(
      outputView({
        mime: ERROR_MIME,
        text: JSON.stringify({ name: 'ValueError', message: 'bad', stack: 'line 1' }),
      }),
    ).toEqual({ kind: 'error', text: 'ValueError: bad\nline 1' });
    expect(outputView({ mime: ERROR_MIME, text: 'raw' }).text).toBe('raw');
    expect(outputView({ mime: 'application/json', text: '{}' }).kind).toBe('text');
    expect(outputView({ mime: 'image/png', data: 'AAAA' })).toEqual({
      kind: 'unsupported',
      text: 'This image/png output is shown only in VS Code.',
    });
    const items = [
      { mime: 'text/html', text: '<b>1</b>' },
      { mime: 'text/plain', text: '1' },
    ];
    expect(bestItem(items)?.mime).toBe('text/plain');
    expect(bestItem([])).toBeNull();
  });
});
