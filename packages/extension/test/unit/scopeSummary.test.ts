import type { ManifestEntry } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import {
  describeScope,
  PREVIEW_WITHHELD_LIMIT,
  summariseScope,
} from '../../src/host/scopeSummary.js';
import { directoryEntry, fileEntry, protectedEntry } from '../../src/host/scopeScanner.js';

function entries(...list: ManifestEntry[]): Map<string, ManifestEntry> {
  return new Map(list.map((entry) => [entry.path, entry]));
}

describe('summariseScope', () => {
  it('counts shared files, folders and read-only files, leaving protected paths out', () => {
    const summary = summariseScope(
      entries(
        directoryEntry('src'),
        fileEntry('src/a.ts', 10),
        fileEntry('logo.png', 10),
        protectedEntry('.env', 'file'),
        protectedEntry('.aws', 'dir'),
      ),
      ['.env', '.aws'],
      false,
    );
    expect(summary).toEqual({
      files: 2,
      folders: 1,
      readOnlyFiles: 1,
      withheld: ['.aws', '.env'],
      truncated: false,
    });
  });
});

describe('describeScope', () => {
  it('lists withheld paths and the gitignore behaviour', () => {
    const text = describeScope(
      'app',
      { files: 1, folders: 0, readOnlyFiles: 0, withheld: ['.env'], truncated: false },
      true,
    );
    expect(text.message).toBe('Share app with CoEdit?');
    expect(text.detail).toContain('1 file in 0 folders will be shared.');
    expect(text.detail).toContain('1 protected path stays on this computer');
    expect(text.detail).toContain('  • .env');
    expect(text.detail).toContain('.gitignore');
  });

  it('shortens long withheld lists and warns about truncation', () => {
    const withheld = Array.from(
      { length: PREVIEW_WITHHELD_LIMIT + 3 },
      (_, index) => `s${String(index)}.pem`,
    );
    const text = describeScope(
      'repo',
      { files: 5, folders: 2, readOnlyFiles: 2, withheld, truncated: true },
      false,
    );
    expect(text.detail).toContain('and 3 more');
    expect(text.detail).toContain('2 binary or large files are read-only');
    expect(text.detail).toContain('only part of it');
    expect(text.detail).not.toContain('.gitignore');
  });

  it('says when nothing is protected', () => {
    const text = describeScope(
      'notes.md',
      { files: 1, folders: 0, readOnlyFiles: 0, withheld: [], truncated: false },
      true,
    );
    expect(text.detail).toContain('No files match your protection rules.');
  });
});
