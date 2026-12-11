import { MAX_NOTEBOOK_BYTES } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import {
  fileEntry,
  isBinaryPath,
  isNotebookPath,
  MAX_TEXT_BYTES,
  MAX_TEXT_BYTES_LIMIT,
  MIN_TEXT_BYTES_LIMIT,
  scanScope,
  textLimitFromKilobytes,
  type DirectoryListing,
  type ScanOptions,
  type ScanSource,
} from '../../src/host/scopeScanner.js';

function memorySource(files: Record<string, string>): ScanSource {
  const paths = Object.keys(files);
  return {
    list: (directory) => {
      const prefix = directory === '' ? '' : `${directory}/`;
      const children = new Map<string, DirectoryListing>();
      for (const path of paths) {
        if (!path.startsWith(prefix)) {
          continue;
        }
        const [name = '', ...rest] = path.slice(prefix.length).split('/');
        children.set(
          name,
          rest.length === 0
            ? { name, kind: 'file', size: (files[path] ?? '').length }
            : { name, kind: 'dir', size: 0 },
        );
      }
      return Promise.resolve([...children.values()]);
    },
    readText: (path) => Promise.resolve(files[path] ?? null),
  };
}

const defaults: ScanOptions = { coeditignore: null, patterns: [], protectGitignored: true };

async function scan(files: Record<string, string>, options: Partial<ScanOptions> = {}) {
  return scanScope(memorySource(files), { ...defaults, ...options });
}

describe('scanScope', () => {
  it('lists shared files and directories', async () => {
    const result = await scan({ 'src/index.ts': 'x', 'README.md': 'hi' });
    expect([...result.entries.keys()].sort()).toEqual(['README.md', 'src', 'src/index.ts']);
    expect(result.entries.get('src')?.kind).toBe('dir');
    expect(result.entries.get('src/index.ts')?.kind).toBe('text');
    expect(result.truncated).toBe(false);
  });

  it('hides gitignored paths and git metadata', async () => {
    const result = await scan({
      '.gitignore': 'dist/\n*.log\n',
      'dist/out.js': 'x',
      'debug.log': 'x',
      '.git/HEAD': 'ref',
      'src/a.ts': 'x',
    });
    const paths = [...result.entries.keys()];
    expect(paths).not.toContain('dist');
    expect(paths).not.toContain('dist/out.js');
    expect(paths).not.toContain('debug.log');
    expect(paths).not.toContain('.git');
    expect(paths).toContain('src/a.ts');
  });

  it('applies nested gitignores relative to their folder', async () => {
    const result = await scan({
      'pkg/.gitignore': 'generated.ts\n',
      'pkg/generated.ts': 'x',
      'generated.ts': 'x',
    });
    expect(result.entries.has('pkg/generated.ts')).toBe(false);
    expect(result.entries.has('generated.ts')).toBe(true);
  });

  it('shares gitignored paths when gitignore protection is off', async () => {
    const result = await scan(
      { '.gitignore': 'dist/\n', 'dist/out.js': 'x' },
      { protectGitignored: false },
    );
    expect(result.entries.has('dist/out.js')).toBe(true);
  });

  it('withholds secrets as protected placeholders without contents', async () => {
    const result = await scan(
      { '.env': 'SECRET=1', 'keys/id.pem': 'key' },
      { patterns: ['keys/'] },
    );
    expect(result.entries.get('.env')).toMatchObject({ protected: true, readOnly: true, size: 0 });
    expect(result.entries.get('keys')).toMatchObject({ protected: true, kind: 'dir' });
    expect(result.entries.has('keys/id.pem')).toBe(false);
    expect(result.withheld).toEqual(expect.arrayContaining(['.env', 'keys']));
  });

  it('honours a coeditignore that un-protects a default secret', async () => {
    const result = await scan({ '.env.example': 'A=' }, { coeditignore: '!.env.example\n' });
    expect(result.entries.get('.env.example')?.protected).toBe(false);
  });

  it('limits a file share to the chosen files and their folders', async () => {
    const result = await scan(
      { 'src/a.ts': 'a', 'src/b.ts': 'b', 'docs/c.md': 'c', 'top.ts': 't' },
      { onlyPaths: new Set(['src/a.ts']) },
    );
    expect([...result.entries.keys()].sort()).toEqual(['src', 'src/a.ts']);
  });

  it('shares picked folders with their contents and leaves out excluded paths', async () => {
    const result = await scan(
      {
        'src/a.ts': 'a',
        'src/gen/out.js': 'o',
        'src/lib/b.ts': 'b',
        'docs/c.md': 'c',
        'top.ts': 't',
      },
      { onlyPaths: new Set(['src', 'top.ts']), excluded: new Set(['src/gen']) },
    );
    expect([...result.entries.keys()].sort()).toEqual([
      'src',
      'src/a.ts',
      'src/lib',
      'src/lib/b.ts',
      'top.ts',
    ]);
    const whole = await scan({ 'a.ts': 'a', 'build/x.js': 'x' }, { excluded: new Set(['build']) });
    expect([...whole.entries.keys()]).toEqual(['a.ts']);
  });

  it('shares files over the editable size limit read-only, with a configurable limit', async () => {
    const big = 'x'.repeat(100 * 1024);
    const normal = await scan({ 'big.txt': big, 'small.txt': 'hi' });
    expect(normal.entries.get('big.txt')).toMatchObject({ kind: 'text', readOnly: false });
    const strict = await scan({ 'big.txt': big, 'small.txt': 'hi' }, { maxTextBytes: 64 * 1024 });
    expect(strict.entries.get('big.txt')).toMatchObject({ kind: 'binary', readOnly: true });
    expect(strict.entries.get('small.txt')).toMatchObject({ kind: 'text', readOnly: false });
    expect(textLimitFromKilobytes(undefined)).toBe(MAX_TEXT_BYTES);
    expect(textLimitFromKilobytes(Number.NaN)).toBe(MAX_TEXT_BYTES);
    expect(textLimitFromKilobytes(512)).toBe(512 * 1024);
    expect(textLimitFromKilobytes(1)).toBe(MIN_TEXT_BYTES_LIMIT);
    expect(textLimitFromKilobytes(100_000)).toBe(MAX_TEXT_BYTES_LIMIT);
  });

  it('marks the scan truncated past the entry limit', async () => {
    const result = await scan({ 'a.ts': '', 'b.ts': '', 'c.ts': '' }, { maxEntries: 2 });
    expect(result.entries.size).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it('skips names that are not valid shared paths', async () => {
    const result = await scan({ 'bad:name.ts': 'x', 'good.ts': 'y' });
    expect([...result.entries.keys()]).toEqual(['good.ts']);
  });
});

describe('fileEntry', () => {
  it('treats known binary extensions and large files as read-only binaries', () => {
    expect(isBinaryPath('assets/logo.PNG')).toBe(true);
    expect(isBinaryPath('.png')).toBe(false);
    expect(fileEntry('logo.png', 10)).toMatchObject({ kind: 'binary', readOnly: true });
    expect(fileEntry('huge.txt', MAX_TEXT_BYTES + 1)).toMatchObject({ kind: 'binary' });
    expect(fileEntry('small.txt', 3)).toMatchObject({ kind: 'text', readOnly: false });
    expect(fileEntry('analysis.IPYNB', MAX_TEXT_BYTES + 1)).toMatchObject({
      kind: 'notebook',
      readOnly: false,
    });
    expect(fileEntry('huge.ipynb', MAX_NOTEBOOK_BYTES + 1)).toMatchObject({ kind: 'binary' });
    expect(isNotebookPath('a/b.ipynb')).toBe(true);
    expect(isNotebookPath('a/b.py')).toBe(false);
  });
});
