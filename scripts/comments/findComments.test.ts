import { describe, expect, it } from 'vitest';
import { findComments } from './findComments.js';

const textsIn = (source: string, fileName = 'sample.ts'): string[] =>
  findComments(fileName, source).map((comment) => comment.text);

describe('findComments', () => {
  it('finds a line comment', () => {
    expect(textsIn('// note\nconst a = 1;\n')).toEqual(['// note']);
  });

  it('finds a block comment between tokens', () => {
    expect(textsIn('const a = /* inline */ 1;\n')).toEqual(['/* inline */']);
  });

  it('finds a JSDoc comment', () => {
    expect(textsIn('/** Adds. */\nexport function add(): number {\n  return 1;\n}\n')).toEqual([
      '/** Adds. */',
    ]);
  });

  it('finds a trailing comment at the end of a line', () => {
    expect(textsIn('const a = 1; // trailing\nconst b = 2;\n')).toEqual(['// trailing']);
  });

  it('finds a comment at the end of the file', () => {
    expect(textsIn('const a = 1;\n// last\n')).toEqual(['// last']);
  });

  it('finds commented-out code inside a function body', () => {
    expect(textsIn('function f(): void {\n  // f();\n}\n')).toEqual(['// f();']);
  });

  it('reports each comment once with its line and column', () => {
    expect(findComments('sample.ts', 'const a = 1;\n  /* x */ const b = 2;\n')).toEqual([
      { line: 2, column: 3, text: '/* x */' },
    ]);
  });

  it('reports several comments in source order', () => {
    expect(textsIn('/* b */ const a = 1; // c\n// d\nconst e = 2;\n')).toEqual([
      '/* b */',
      '// c',
      '// d',
    ]);
  });

  it('ignores comment markers inside strings and URLs', () => {
    expect(textsIn('const url = \'https://example.com/a\';\nconst s = "/* not */";\n')).toEqual([]);
  });

  it('ignores comment markers inside template literals and substitutions', () => {
    expect(
      textsIn('const a = 1;\nconst t = `${String(a)}// not a comment /* nor this */`;\n'),
    ).toEqual([]);
  });

  it('ignores comment markers inside regular expressions', () => {
    expect(textsIn('const pattern = /\\/\\/.*$/;\nconst other = /a\\/*b/;\n')).toEqual([]);
  });

  it('ignores a shebang line', () => {
    expect(textsIn('#!/usr/bin/env node\nconst a = 1;\n', 'cli.mjs')).toEqual([]);
  });

  it('parses JavaScript module files', () => {
    expect(textsIn('export default { a: 1 }; // js\n', 'config.mjs')).toEqual(['// js']);
  });
});
