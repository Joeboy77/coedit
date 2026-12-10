export interface Hunk {
  readonly id: string;
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

export interface DraftEdit {
  readonly offset: number;
  readonly deleteLength: number;
  readonly insertText: string;
}

export type TextDelta = readonly {
  readonly insert?: unknown;
  readonly delete?: number | undefined;
  readonly retain?: number | undefined;
}[];

interface Location {
  readonly hunk: number | null;
  readonly live: number;
}

export function sortedHunks(live: string, hunks: readonly Hunk[]): Hunk[] {
  const ordered = [...hunks]
    .map((hunk) => {
      const from = Math.max(0, Math.min(hunk.from, live.length));
      return { ...hunk, from, to: Math.max(from, Math.min(hunk.to, live.length)) };
    })
    .sort((first, second) => first.from - second.from || first.to - second.to);
  const kept: Hunk[] = [];
  for (const hunk of ordered) {
    const previous = kept.at(-1);
    if (previous === undefined || previous.to <= hunk.from) {
      kept.push(hunk);
    }
  }
  return kept;
}

export function applyHunks(live: string, hunks: readonly Hunk[]): string {
  let result = '';
  let position = 0;
  for (const hunk of sortedHunks(live, hunks)) {
    result += live.slice(position, hunk.from) + hunk.insert;
    position = hunk.to;
  }
  return result + live.slice(position);
}

function locate(live: string, ordered: readonly Hunk[], offset: number): Location {
  let draft = 0;
  let previous = 0;
  for (const [index, hunk] of ordered.entries()) {
    const gap = hunk.from - previous;
    if (offset < draft + gap) {
      return { hunk: null, live: previous + (offset - draft) };
    }
    draft += gap;
    if (offset <= draft + hunk.insert.length) {
      return { hunk: index, live: hunk.from };
    }
    draft += hunk.insert.length;
    previous = hunk.to;
  }
  return { hunk: null, live: Math.min(live.length, previous + (offset - draft)) };
}

function trimmed(live: string, from: number, to: number, insert: string) {
  const original = live.slice(from, to);
  const limit = Math.min(original.length, insert.length);
  let prefix = 0;
  while (prefix < limit && original[prefix] === insert[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    original[original.length - 1 - suffix] === insert[insert.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    from: from + prefix,
    to: to - suffix,
    insert: insert.slice(prefix, insert.length - suffix),
  };
}

export function editHunks(
  live: string,
  hunks: readonly Hunk[],
  edit: DraftEdit,
  newId: () => string,
): Hunk[] {
  const ordered = sortedHunks(live, hunks);
  const start = locate(live, ordered, edit.offset);
  const end = locate(live, ordered, edit.offset + edit.deleteLength);
  const liveFrom = start.hunk === null ? start.live : (ordered[start.hunk]?.from ?? start.live);
  const liveTo = end.hunk === null ? end.live : (ordered[end.hunk]?.to ?? end.live);
  const touched = ordered.filter((hunk) => hunk.from <= liveTo && hunk.to >= liveFrom);
  const untouched = ordered.filter((hunk) => !touched.includes(hunk));
  const from = Math.min(liveFrom, ...touched.map((hunk) => hunk.from));
  const to = Math.max(liveTo, ...touched.map((hunk) => hunk.to));
  let draftFrom = from;
  for (const hunk of untouched) {
    if (hunk.to <= from) {
      draftFrom += hunk.insert.length - (hunk.to - hunk.from);
    }
  }
  let before = '';
  let position = from;
  for (const hunk of touched) {
    before += live.slice(position, hunk.from) + hunk.insert;
    position = hunk.to;
  }
  before += live.slice(position, to);
  const startInside = edit.offset - draftFrom;
  const endInside = edit.offset + edit.deleteLength - draftFrom;
  const after = before.slice(0, startInside) + edit.insertText + before.slice(endInside);
  const next = trimmed(live, from, to, after);
  if (next.from === next.to && next.insert === '') {
    return untouched;
  }
  return sortedHunks(live, [...untouched, { id: touched[0]?.id ?? newId(), ...next }]);
}

export function deltaEdits(delta: TextDelta): DraftEdit[] {
  const edits: DraftEdit[] = [];
  let index = 0;
  const add = (deleteLength: number, insertText: string): void => {
    const last = edits.at(-1);
    if (last !== undefined && last.offset + last.deleteLength === index) {
      edits[edits.length - 1] = {
        offset: last.offset,
        deleteLength: last.deleteLength + deleteLength,
        insertText: last.insertText + insertText,
      };
    } else {
      edits.push({ offset: index, deleteLength, insertText });
    }
  };
  for (const change of delta) {
    if (change.retain !== undefined) {
      index += change.retain;
    } else if (change.delete !== undefined) {
      add(change.delete, '');
      index += change.delete;
    } else if (typeof change.insert === 'string') {
      add(0, change.insert);
    }
  }
  return edits;
}

export function applyDraftEdits(
  live: string,
  hunks: readonly Hunk[],
  edits: readonly DraftEdit[],
  newId: () => string,
): Hunk[] {
  let next = sortedHunks(live, hunks);
  for (const edit of [...edits].sort((first, second) => second.offset - first.offset)) {
    next = editHunks(live, next, edit, newId);
  }
  return next;
}

export function wholeFileHunk(live: string, draft: string, id: string): Hunk[] {
  const next = trimmed(live, 0, live.length, draft);
  return next.from === next.to && next.insert === '' ? [] : [{ id, ...next }];
}

export function draftToLive(live: string, hunks: readonly Hunk[], offset: number): number {
  const location = locate(live, sortedHunks(live, hunks), offset);
  return location.live;
}

export function liveToDraft(live: string, hunks: readonly Hunk[], offset: number): number {
  let draft = offset;
  for (const hunk of sortedHunks(live, hunks)) {
    if (hunk.to <= offset) {
      draft += hunk.insert.length - (hunk.to - hunk.from);
    } else if (hunk.from < offset) {
      draft += hunk.from + hunk.insert.length - offset;
    }
  }
  return draft;
}
