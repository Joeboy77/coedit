import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  addToScope,
  isInScope,
  isWithin,
  leadsIntoScope,
  removeFromScope,
  sameScope,
  type ScopePaths,
} from '../../src/host/scopePaths.js';

const picked = (paths: string[], excluded: string[] = []): ScopePaths => ({
  onlyPaths: new Set(paths),
  ...(excluded.length === 0 ? {} : { excluded: new Set(excluded) }),
});

describe('scope paths', () => {
  it('treats a folder as containing everything below it, and nothing that only shares a prefix', () => {
    expect(isWithin('src/a.ts', 'src')).toBe(true);
    expect(isWithin('src', 'src')).toBe(true);
    expect(isWithin('srcx/a.ts', 'src')).toBe(false);
    const scope = picked(['src'], ['src/gen']);
    expect(isInScope(scope, 'src/a.ts')).toBe(true);
    expect(isInScope(scope, 'src/gen/x.js')).toBe(false);
    expect(isInScope(scope, 'docs/a.md')).toBe(false);
    expect(isInScope({}, 'anything')).toBe(true);
  });

  it('walks into folders that lead to picked paths', () => {
    const scope = picked(['a/b/c.ts']);
    expect(leadsIntoScope(scope, 'a', true)).toBe(true);
    expect(leadsIntoScope(scope, 'a/b', true)).toBe(true);
    expect(leadsIntoScope(scope, 'a/other.ts', false)).toBe(false);
    expect(leadsIntoScope(scope, 'z', true)).toBe(false);
    expect(leadsIntoScope({ excluded: new Set(['a']) }, 'a', true)).toBe(false);
  });

  it('adds paths to picked scopes and lifts exclusions', () => {
    expect(sameScope(addToScope(picked(['a.ts']), 'src'), picked(['a.ts', 'src']))).toBe(true);
    expect(sameScope(addToScope(picked(['src']), 'src/x.ts'), picked(['src']))).toBe(true);
    expect(
      sameScope(addToScope(picked(['src/x.ts', 'b.ts']), 'src'), picked(['b.ts', 'src'])),
    ).toBe(true);
    expect(sameScope(addToScope({ excluded: new Set(['build']) }, 'build'), {})).toBe(true);
    expect(
      sameScope(addToScope(picked(['src'], ['src/gen']), 'src/gen/keep.ts'), picked(['src'])),
    ).toBe(true);
  });

  it('removes paths, excluding them inside picked folders, and never empties the scope', () => {
    const removed = removeFromScope(picked(['src', 'a.ts']), 'src/gen');
    expect(removed !== null && sameScope(removed, picked(['src', 'a.ts'], ['src/gen']))).toBe(true);
    const dropped = removeFromScope(picked(['src', 'a.ts']), 'a.ts');
    expect(dropped !== null && sameScope(dropped, picked(['src']))).toBe(true);
    expect(removeFromScope(picked(['src']), 'src')).toBeNull();
    expect(removeFromScope(picked(['src/a.ts']), '')).toBeNull();
    const whole = removeFromScope({}, 'build');
    expect(whole !== null && sameScope(whole, { excluded: new Set(['build']) })).toBe(true);
    expect(removeFromScope({}, '')).toBeNull();
  });

  it('keeps a removed path out of scope and an added path in scope', () => {
    const segment = fc.constantFrom('a', 'b', 'c');
    const path = fc.array(segment, { minLength: 1, maxLength: 3 }).map((parts) => parts.join('/'));
    fc.assert(
      fc.property(
        fc.array(path, { minLength: 1, maxLength: 4 }),
        path,
        path,
        (start, added, removed) => {
          const scope = picked(start);
          const grown = addToScope(scope, added);
          expect(isInScope(grown, added)).toBe(true);
          const shrunk = removeFromScope(grown, removed);
          if (shrunk !== null) {
            expect(isInScope(shrunk, removed)).toBe(false);
          }
        },
      ),
    );
  });
});
