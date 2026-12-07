import { describe, expect, it } from 'vitest';
import { isWithin, normaliseSharedPath, parentOf } from '../src/files/sharedPath.js';

describe('normaliseSharedPath', () => {
  it.each(['a.txt', 'src/index.ts', 'deep/er/path/file.tar.gz', '.env', 'dir with space/x'])(
    'accepts %j',
    (path) => {
      expect(normaliseSharedPath(path)).toBe(path);
    },
  );

  it.each([
    ['empty', ''],
    ['absolute', '/etc/passwd'],
    ['parent traversal', '../secret'],
    ['nested traversal', 'src/../../secret'],
    ['a dot segment', 'src/./x'],
    ['an empty segment', 'src//x'],
    ['a trailing slash', 'src/'],
    ['a backslash', 'src\\..\\x'],
    ['a drive letter', 'C:/x'],
    ['a NUL byte', 'a\u0000b'],
    ['a newline', 'a\nb'],
    ['a trailing dot', 'file.'],
    ['surrounding spaces', ' file'],
    ['a very long segment', 'x'.repeat(256)],
    ['a very long path', `${'a/'.repeat(2_048)}b`],
  ])('rejects %s', (_label, path) => {
    expect(normaliseSharedPath(path)).toBeNull();
  });
});

describe('path helpers', () => {
  it('find the parent directory', () => {
    expect(parentOf('a/b/c')).toBe('a/b');
    expect(parentOf('a')).toBeNull();
  });

  it('test containment by whole segments', () => {
    expect(isWithin('src/a.ts', 'src')).toBe(true);
    expect(isWithin('src', 'src')).toBe(true);
    expect(isWithin('srcx/a.ts', 'src')).toBe(false);
  });
});
