import { describe, expect, it } from 'vitest';
import { isSamePath, pathBelow, trimTrailingSlashes } from '../../src/host/rootPaths.js';

describe('root paths', () => {
  it('trims trailing slashes', () => {
    expect(trimTrailingSlashes('/a/b//')).toBe('/a/b');
    expect(trimTrailingSlashes('/a/b')).toBe('/a/b');
  });

  it('compares roots with or without case', () => {
    expect(isSamePath('/c:/Work/', '/C:/work', true)).toBe(true);
    expect(isSamePath('/c:/Work/', '/C:/work', false)).toBe(false);
    expect(isSamePath('/home/a/', '/home/a', false)).toBe(true);
  });

  it('finds the part of a path below the root', () => {
    expect(pathBelow('/C:/Work/', '/c:/work/src/App.ts', true)).toBe('src/App.ts');
    expect(pathBelow('/C:/Work', '/c:/work/src/App.ts', false)).toBeNull();
    expect(pathBelow('/home/a', '/home/a/b.ts', false)).toBe('b.ts');
    expect(pathBelow('/home/a', '/home/ab/c.ts', false)).toBeNull();
    expect(pathBelow('/home/a', '/home/a', false)).toBeNull();
  });
});
