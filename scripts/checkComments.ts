import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { findComments, SOURCE_EXTENSIONS } from './comments/findComments.js';

const repositoryRoot = join(import.meta.dirname, '..');
const scannedDirectories = ['packages', 'scripts'];
const scannedRootFiles = ['eslint.config.mjs', 'vitest.config.ts'];
const skippedDirectories = new Set(['node_modules', 'dist', 'out', 'coverage', '.vscode-test']);

function* sourceFilesUnder(directory: string): Generator<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name)) {
        yield* sourceFilesUnder(path);
      }
    } else if (SOURCE_EXTENSIONS.has(extname(entry.name))) {
      yield path;
    }
  }
}

function filesToScan(): string[] {
  return [
    ...scannedDirectories.flatMap((directory) => [
      ...sourceFilesUnder(join(repositoryRoot, directory)),
    ]),
    ...scannedRootFiles.map((file) => join(repositoryRoot, file)),
  ];
}

function main(): void {
  const files = filesToScan();
  let violations = 0;
  for (const file of files) {
    for (const comment of findComments(file, readFileSync(file, 'utf8'))) {
      violations += 1;
      const firstLine = comment.text.split('\n')[0] ?? '';
      console.error(
        `${relative(repositoryRoot, file)}:${String(comment.line)}:${String(comment.column)}  ${firstLine}`,
      );
    }
  }
  if (violations > 0) {
    console.error(`\n${String(violations)} comment(s) found. CoEdit source contains no comments.`);
    process.exitCode = 1;
    return;
  }
  console.log(`No comments in ${String(files.length)} source files.`);
}

main();
