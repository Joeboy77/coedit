import type { Participant } from '@coedit/core';
import type * as Y from 'yjs';
import { toAbsoluteIndex } from './positions.js';

export const NAME_LABEL_MS = 3_000;

export interface RemoteSelection {
  readonly start: number;
  readonly end: number;
}

export interface RemoteMarks {
  readonly userId: string;
  readonly name: string;
  readonly colorIndex: number;
  readonly cursors: readonly number[];
  readonly selections: readonly RemoteSelection[];
  readonly showLabel: boolean;
}

export function remoteMarksFor(
  participants: readonly Participant[],
  fileId: string,
  text: Y.Text,
  colors: ReadonlyMap<string, number>,
  now: number,
): RemoteMarks[] {
  const marks: RemoteMarks[] = [];
  for (const participant of participants) {
    const { state } = participant;
    if (state.fileId !== fileId) {
      continue;
    }
    const cursors: number[] = [];
    const selections: RemoteSelection[] = [];
    for (const range of state.selections) {
      const anchor = toAbsoluteIndex(text, range.anchor);
      const head = toAbsoluteIndex(text, range.head);
      if (anchor === null || head === null) {
        continue;
      }
      cursors.push(head);
      if (anchor !== head) {
        selections.push({ start: Math.min(anchor, head), end: Math.max(anchor, head) });
      }
    }
    marks.push({
      userId: participant.userId,
      name: state.user.name,
      colorIndex: colors.get(participant.userId) ?? 0,
      cursors,
      selections,
      showLabel: state.typingAt !== null && now - state.typingAt < NAME_LABEL_MS,
    });
  }
  return marks;
}

export function nextLabelExpiry(participants: readonly Participant[], now: number): number | null {
  const expiries = participants
    .map((participant) => participant.state.typingAt)
    .filter((typingAt): typingAt is number => typingAt !== null && now - typingAt < NAME_LABEL_MS)
    .map((typingAt) => typingAt + NAME_LABEL_MS);
  return expiries.length === 0 ? null : Math.min(...expiries);
}

export function editorMarks(marks: RemoteMarks, toEditor: (offset: number) => number): RemoteMarks {
  return {
    ...marks,
    cursors: marks.cursors.map(toEditor),
    selections: marks.selections.map((selection) => ({
      ...selection,
      start: toEditor(selection.start),
      end: toEditor(selection.end),
    })),
  };
}
