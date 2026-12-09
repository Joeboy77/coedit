import { MAX_CHANGED_FILES } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import { collectChanges, type CollectInput } from '../../src/review/collectChanges.js';
import { reviewPairs, reviewTitle, skippedSummary } from '../../src/review/reviewText.js';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function input(overrides: Partial<CollectInput> = {}): CollectInput {
  const originals: Record<string, Uint8Array> = {
    'src/app.ts': encode('const key = "sk_live_123";\n'),
    'src/gone.ts': encode('old\n'),
    '.env': encode('KEY=sk_live_123\n'),
    'logo.png': new Uint8Array([137, 80, 0, 1]),
    'big.txt': encode('z'.repeat(100)),
    'bad.txt': new Uint8Array([0xc3, 0x28]),
  };
  return {
    branch: 'feature',
    changes: [
      { path: 'src/app.ts', exists: true },
      { path: 'src/new.ts', exists: true },
      { path: 'src/gone.ts', exists: false },
      { path: '.env', exists: true },
      { path: 'logo.png', exists: true },
      { path: 'big.txt', exists: true },
      { path: 'bad.txt', exists: true },
      { path: 'never.ts', exists: false },
      { path: 'src/app.ts', exists: true },
    ],
    reviewable: (path) => (path === '.env' ? null : path === 'logo.png' ? 'binary' : 'text'),
    readOriginal: (path) => Promise.resolve(originals[path] ?? null),
    textLimit: 50,
    mask: (text) => text.replaceAll('sk_live_123', '••••'),
    ...overrides,
  };
}

describe('collecting changes', () => {
  it('describe each reviewable change once, masked, with protected files left out', async () => {
    const changes = await collectChanges(input());
    expect(changes.branch).toBe('feature');
    expect(changes.files).toEqual([
      { path: 'bad.txt', status: 'modified', original: null, skipped: 'binary' },
      { path: 'big.txt', status: 'modified', original: null, skipped: 'large' },
      { path: 'logo.png', status: 'modified', original: null, skipped: 'binary' },
      { path: 'src/app.ts', status: 'modified', original: 'const key = "••••";\n', skipped: null },
      { path: 'src/gone.ts', status: 'deleted', original: 'old\n', skipped: null },
      { path: 'src/new.ts', status: 'added', original: null, skipped: null },
    ]);
    expect(JSON.stringify(changes)).not.toContain('.env');
    expect(JSON.stringify(changes)).not.toContain('sk_live_123');
  });

  it('mark new binary files and stop at the file limit', async () => {
    const added = await collectChanges(
      input({
        changes: [{ path: 'logo.png', exists: true }],
        readOriginal: () => Promise.resolve(null),
      }),
    );
    expect(added.files).toEqual([
      { path: 'logo.png', status: 'added', original: null, skipped: 'binary' },
    ]);
    const many = await collectChanges(
      input({
        changes: Array.from({ length: MAX_CHANGED_FILES + 5 }, (_, index) => ({
          path: `f${String(index).padStart(5, '0')}.ts`,
          exists: true,
        })),
        readOriginal: () => Promise.resolve(null),
      }),
    );
    expect(many.files).toHaveLength(MAX_CHANGED_FILES);
  });

  it('pair originals with live files and summarise what is left out', async () => {
    const changes = await collectChanges(input());
    expect(reviewPairs(changes)).toEqual([
      { path: 'src/app.ts', original: 'const key = "••••";\n', currentIsLive: true },
      { path: 'src/gone.ts', original: 'old\n', currentIsLive: false },
      { path: 'src/new.ts', original: '', currentIsLive: true },
    ]);
    expect(skippedSummary(changes)).toBe(
      'Not shown: 2 binary files and 1 large file (bad.txt, big.txt, logo.png).',
    );
    expect(skippedSummary({ branch: null, files: [] })).toBeNull();
    expect(
      skippedSummary({
        branch: null,
        files: [{ path: 'a.bin', status: 'added', original: null, skipped: 'binary' }],
      }),
    ).toBe('Not shown: 1 binary file (a.bin).');
    expect(reviewTitle('Ama', changes)).toBe('Changes by Ama on feature');
    expect(reviewTitle('Ama', { branch: null, files: [] })).toBe('Changes by Ama');
  });
});
