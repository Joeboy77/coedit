import { PARTICIPANT_COLORS } from '@coedit/core';

export function cursorColorId(colorIndex: number): string {
  return `coedit.participant${String(colorIndex + 1)}`;
}

export function selectionColorId(colorIndex: number): string {
  return `coedit.participant${String(colorIndex + 1)}Selection`;
}

export const COLOR_INDEXES: readonly number[] = PARTICIPANT_COLORS.map((_, index) => index);
