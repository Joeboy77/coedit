import diff from 'fast-diff';

export interface TextEdit {
  readonly offset: number;
  readonly deleteLength: number;
  readonly insertText: string;
}

type Bias = 'before' | 'after';

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function splitsUnit(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) {
    return false;
  }
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return (before === 0x0d && after === 0x0a) || (isHighSurrogate(before) && isLowSurrogate(after));
}

function alignToUnits(before: string, edit: TextEdit): TextEdit {
  let start = edit.offset;
  let end = edit.offset + edit.deleteLength;
  let insertText = edit.insertText;
  if (splitsUnit(before, start)) {
    start -= 1;
    insertText = before.charAt(start) + insertText;
  }
  if (splitsUnit(before, end)) {
    insertText += before.charAt(end);
    end += 1;
  }
  return { offset: start, deleteLength: end - start, insertText };
}

function mergeTouching(edits: readonly TextEdit[]): TextEdit[] {
  const merged: TextEdit[] = [];
  for (const edit of edits) {
    const previous = merged.at(-1);
    if (previous !== undefined && previous.offset + previous.deleteLength >= edit.offset) {
      merged[merged.length - 1] = {
        offset: previous.offset,
        deleteLength: edit.offset + edit.deleteLength - previous.offset,
        insertText: previous.insertText + edit.insertText,
      };
    } else {
      merged.push(edit);
    }
  }
  return merged;
}

export function diffEdits(before: string, after: string): TextEdit[] {
  if (before === after) {
    return [];
  }
  const edits: TextEdit[] = [];
  let offset = 0;
  let current: { offset: number; deleteLength: number; insertText: string } | null = null;
  for (const [operation, text] of diff(before, after)) {
    if (operation === diff.EQUAL) {
      if (current !== null) {
        edits.push(current);
        current = null;
      }
      offset += text.length;
    } else if (operation === diff.DELETE) {
      current ??= { offset, deleteLength: 0, insertText: '' };
      current.deleteLength += text.length;
      offset += text.length;
    } else {
      current ??= { offset, deleteLength: 0, insertText: '' };
      current.insertText += text;
    }
  }
  if (current !== null) {
    edits.push(current);
  }
  return mergeTouching(edits.map((edit) => alignToUnits(before, edit)));
}

export function applyEdits(text: string, edits: readonly TextEdit[]): string {
  let result = '';
  let cursor = 0;
  for (const edit of edits) {
    result += text.slice(cursor, edit.offset) + edit.insertText;
    cursor = edit.offset + edit.deleteLength;
  }
  return result + text.slice(cursor);
}

export function mapOffset(offset: number, edits: readonly TextEdit[], bias: Bias): number {
  let shift = 0;
  for (const edit of edits) {
    const end = edit.offset + edit.deleteLength;
    const growth = edit.insertText.length - edit.deleteLength;
    if (offset < edit.offset) {
      break;
    }
    if (offset === edit.offset) {
      if (bias === 'before') {
        break;
      }
      if (edit.deleteLength > 0) {
        return offset + shift + edit.insertText.length;
      }
      shift += growth;
      continue;
    }
    if (offset < end) {
      return edit.offset + shift + edit.insertText.length;
    }
    shift += growth;
  }
  return offset + shift;
}

export function mapEdits(edits: readonly TextEdit[], through: readonly TextEdit[]): TextEdit[] {
  return edits.map((edit) => {
    if (edit.deleteLength === 0) {
      const at = mapOffset(edit.offset, through, 'after');
      return { offset: at, deleteLength: 0, insertText: edit.insertText };
    }
    const start = mapOffset(edit.offset, through, 'after');
    const end = Math.max(start, mapOffset(edit.offset + edit.deleteLength, through, 'before'));
    return { offset: start, deleteLength: end - start, insertText: edit.insertText };
  });
}
