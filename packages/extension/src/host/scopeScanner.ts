import {
  MAX_NOTEBOOK_BYTES,
  normaliseSharedPath,
  ProtectionRules,
  type GitIgnoreFile,
  type ManifestEntry,
} from '@coedit/core';
import { leadsIntoScope, type ScopePaths } from './scopePaths.js';

export const MAX_SHARED_ENTRIES = 20_000;
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;

export const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'bmp',
  'ico',
  'webp',
  'tiff',
  'psd',
  'pdf',
  'zip',
  'gz',
  'tgz',
  'bz2',
  'xz',
  '7z',
  'rar',
  'jar',
  'war',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'exe',
  'dll',
  'so',
  'dylib',
  'bin',
  'o',
  'a',
  'lib',
  'class',
  'pyc',
  'wasm',
  'mp3',
  'mp4',
  'mov',
  'avi',
  'mkv',
  'wav',
  'flac',
  'ogg',
  'webm',
  'sqlite',
  'db',
  'parquet',
]);

export type EntryKind = 'file' | 'dir';

export interface DirectoryListing {
  readonly name: string;
  readonly kind: EntryKind;
  readonly size: number;
}

export interface ScanSource {
  readonly list: (path: string) => Promise<readonly DirectoryListing[]>;
  readonly readText: (path: string) => Promise<string | null>;
}

export interface ScanOptions extends ScopePaths {
  readonly coeditignore: string | null;
  readonly patterns: readonly string[];
  readonly protectGitignored: boolean;
  readonly maxEntries?: number;
  readonly maxTextBytes?: number;
}

export interface ScanResult {
  readonly entries: ReadonlyMap<string, ManifestEntry>;
  readonly rules: ProtectionRules;
  readonly withheld: readonly string[];
  readonly truncated: boolean;
}

export function isNotebookPath(path: string): boolean {
  return path.toLowerCase().endsWith('.ipynb');
}

export function isBinaryPath(path: string): boolean {
  const name = path.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 && BINARY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

export const MIN_TEXT_BYTES_LIMIT = 64 * 1024;
export const MAX_TEXT_BYTES_LIMIT = 3 * 1024 * 1024;

export function textLimitFromKilobytes(kilobytes: number | undefined): number {
  if (kilobytes === undefined || !Number.isFinite(kilobytes)) {
    return MAX_TEXT_BYTES;
  }
  return Math.min(
    MAX_TEXT_BYTES_LIMIT,
    Math.max(MIN_TEXT_BYTES_LIMIT, Math.round(kilobytes * 1024)),
  );
}

export function fileEntry(
  path: string,
  size: number,
  maxTextBytes = MAX_TEXT_BYTES,
): ManifestEntry {
  if (isNotebookPath(path) && size <= MAX_NOTEBOOK_BYTES) {
    return { path, kind: 'notebook', size, readOnly: false, protected: false };
  }
  const binary = isBinaryPath(path) || size > maxTextBytes;
  return { path, kind: binary ? 'binary' : 'text', size, readOnly: binary, protected: false };
}

export function protectedEntry(path: string, kind: EntryKind): ManifestEntry {
  return {
    path,
    kind: kind === 'dir' ? 'dir' : 'binary',
    size: 0,
    readOnly: true,
    protected: true,
  };
}

export function directoryEntry(path: string): ManifestEntry {
  return { path, kind: 'dir', size: 0, readOnly: false, protected: false };
}

function joinPath(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`;
}

export async function scanScope(source: ScanSource, options: ScanOptions): Promise<ScanResult> {
  const gitignores: GitIgnoreFile[] = [];
  const entries = new Map<string, ManifestEntry>();
  const withheld: string[] = [];
  const maxEntries = options.maxEntries ?? MAX_SHARED_ENTRIES;
  const { onlyPaths } = options;
  const buildRules = (): ProtectionRules =>
    ProtectionRules.from({
      gitignores,
      coeditignore: options.coeditignore,
      patterns: options.patterns,
      protectGitignored: options.protectGitignored,
    });
  let rules = buildRules();
  let truncated = false;
  const queue: string[] = [''];
  while (queue.length > 0 && !truncated) {
    const directory = queue.shift() ?? '';
    const listing = await source.list(directory);
    if (options.protectGitignored && listing.some((item) => item.name === '.gitignore')) {
      const content = await source.readText(joinPath(directory, '.gitignore'));
      if (content !== null) {
        gitignores.push({ directory, content });
        rules = buildRules();
      }
    }
    for (const item of [...listing].sort((first, second) =>
      first.name.localeCompare(second.name),
    )) {
      const path = normaliseSharedPath(joinPath(directory, item.name));
      if (path === null) {
        continue;
      }
      const visibility = rules.classify(path, item.kind === 'dir');
      if (visibility === 'hidden') {
        continue;
      }
      if (!leadsIntoScope(options, path, item.kind === 'dir')) {
        continue;
      }
      if (entries.size >= maxEntries) {
        truncated = true;
        break;
      }
      if (visibility === 'protected') {
        withheld.push(path);
        entries.set(path, protectedEntry(path, item.kind));
        continue;
      }
      if (item.kind === 'dir') {
        entries.set(path, directoryEntry(path));
        queue.push(path);
      } else {
        entries.set(path, fileEntry(path, item.size, options.maxTextBytes));
      }
    }
  }
  return {
    entries: onlyPaths === undefined ? entries : withoutEmptyDirectories(entries),
    rules,
    withheld,
    truncated,
  };
}

function withoutEmptyDirectories(entries: Map<string, ManifestEntry>): Map<string, ManifestEntry> {
  const needed = new Set<string>();
  for (const [path, entry] of entries) {
    if (entry.kind !== 'dir') {
      const parts = path.split('/');
      for (let index = 1; index < parts.length; index += 1) {
        needed.add(parts.slice(0, index).join('/'));
      }
    }
  }
  return new Map([...entries].filter(([path, entry]) => entry.kind !== 'dir' || needed.has(path)));
}
