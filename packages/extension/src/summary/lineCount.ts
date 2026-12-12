import diff from 'fast-diff';

export interface LineCount {
  readonly added: number;
  readonly removed: number;
}

const FIRST_SURROGATE = 0xd800;
const AFTER_SURROGATES = 0xe000;
const SURROGATES = AFTER_SURROGATES - FIRST_SURROGATE;
const MAX_LINES = 0x10000 - SURROGATES;

function linesOf(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }
  return lines;
}

export function countLines(before: string, after: string): LineCount {
  const old = linesOf(before);
  const next = linesOf(after);
  let start = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) {
    start += 1;
  }
  let end = 0;
  while (
    end < old.length - start &&
    end < next.length - start &&
    old[old.length - 1 - end] === next[next.length - 1 - end]
  ) {
    end += 1;
  }
  const removedLines = old.slice(start, old.length - end);
  const addedLines = next.slice(start, next.length - end);
  const codes = new Map<string, number>();
  const encode = (lines: readonly string[]): string =>
    lines
      .map((line) => {
        const code = codes.get(line) ?? codes.size;
        codes.set(line, code);
        return String.fromCharCode(code < FIRST_SURROGATE ? code : code + SURROGATES);
      })
      .join('');
  const oldCodes = encode(removedLines);
  const newCodes = encode(addedLines);
  if (codes.size > MAX_LINES) {
    return { added: addedLines.length, removed: removedLines.length };
  }
  let added = 0;
  let removed = 0;
  for (const [operation, text] of diff(oldCodes, newCodes)) {
    if (operation === diff.INSERT) {
      added += text.length;
    } else if (operation === diff.DELETE) {
      removed += text.length;
    }
  }
  return { added, removed };
}
