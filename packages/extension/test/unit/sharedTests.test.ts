import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REPORT_PATTERNS,
  matchSharedPath,
  normalisePath,
  relativeTo,
  rootPrefixPattern,
} from '../../src/tests/reportPaths.js';
import { failureTitle, statusText } from '../../src/tests/testsText.js';
import { stableIds } from '../../src/notebooks/stableIds.js';

describe('test report paths', () => {
  it('normalises paths from different runners', () => {
    expect(normalisePath('file:///C:/work/app/a.py')).toBe('C:/work/app/a.py');
    expect(normalisePath('C:\\work\\app\\a.py')).toBe('C:/work/app/a.py');
    expect(normalisePath('./src/a.py')).toBe('src/a.py');
    expect(normalisePath('file:///home/me/a.py')).toBe('/home/me/a.py');
  });

  it('makes paths relative to the shared folder', () => {
    expect(relativeTo('/home/me/app', '/home/me/app/src/a.py', false)).toBe('src/a.py');
    expect(relativeTo('/home/me/app/', '/home/me/app/src/a.py', false)).toBe('src/a.py');
    expect(relativeTo('c:\\Work\\App', 'C:\\work\\app\\src\\a.py', true)).toBe('src/a.py');
    expect(relativeTo('c:\\Work\\App', 'C:\\work\\app\\src\\a.py', false)).toBe(
      'C:/work/app/src/a.py',
    );
    expect(relativeTo('/home/me/app', 'src/a.py', false)).toBe('src/a.py');
  });

  it('matches report paths to the longest shared path', () => {
    const shared = ['a.py', 'src/a.py', 'other/b.py'];
    expect(matchSharedPath('src/a.py', shared, false)).toBe('src/a.py');
    expect(matchSharedPath('/ci/checkout/src/a.py', shared, false)).toBe('src/a.py');
    expect(matchSharedPath('/ci/checkout/lib/a.py', shared, false)).toBe('a.py');
    expect(matchSharedPath('SRC/A.PY', shared, true)).toBe('src/a.py');
    expect(matchSharedPath('SRC/A.PY', shared, false)).toBeNull();
    expect(matchSharedPath('xa.py', shared, false)).toBeNull();
  });

  it('removes the shared folder from messages', () => {
    const unix = rootPrefixPattern('/home/me/app', false);
    expect('at /home/me/app/src/a.py:3 and /home/me/app/b.py'.replace(unix, '')).toBe(
      'at src/a.py:3 and b.py',
    );
    const windows = rootPrefixPattern('c:\\Work\\App', true);
    expect('at C:\\work\\app\\src\\a.py:3 and C:/work/app/b.py'.replace(windows, '')).toBe(
      'at src\\a.py:3 and b.py',
    );
    expect(DEFAULT_REPORT_PATTERNS).toContain('**/junit*.xml');
  });
});

describe('test result text', () => {
  it('names failures and summarises results', () => {
    const failure = {
      name: 'test_sub',
      suite: 'tests.calc',
      message: '\n  assert 1 == 2  \nmore',
      fileId: null,
      line: null,
    };
    expect(failureTitle(failure)).toBe('tests.calc › test_sub: assert 1 == 2');
    expect(failureTitle({ ...failure, suite: '', message: '' })).toBe('test_sub');
    const results = { at: 1, reports: 1, passed: 2, failed: 1, skipped: 0, failures: [] };
    expect(statusText(results)).toBe('$(error) 2 passed, 1 failed');
    expect(statusText({ ...results, failed: 0 })).toBe('$(pass) 2 passed, 0 failed');
  });
});

describe('stable cells', () => {
  it('keeps the longest run of cells that did not move', () => {
    expect([...stableIds([0, 1, 2, 3])]).toEqual([3, 2, 1, 0]);
    expect(stableIds([3, 0, 1, 2])).toEqual(new Set([1, 2, 3]));
    expect(stableIds([1, 0])).toEqual(new Set([1]));
    expect(stableIds([])).toEqual(new Set());
    expect(stableIds([2, 0, 3, 1, 4])).toEqual(new Set([1, 3, 4]));
  });
});
