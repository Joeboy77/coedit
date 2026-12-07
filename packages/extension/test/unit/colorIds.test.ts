import { PARTICIPANT_COLORS } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import { COLOR_INDEXES, cursorColorId, selectionColorId } from '../../src/presence/colorIds.js';
import manifest from '../../package.json' with { type: 'json' };

describe('participant colour ids', () => {
  it('are all contributed by the extension manifest with the core palette', () => {
    const contributed = new Map(
      manifest.contributes.colors.map((color) => [color.id, color.defaults.dark]),
    );
    expect(COLOR_INDEXES).toHaveLength(PARTICIPANT_COLORS.length);
    for (const index of COLOR_INDEXES) {
      expect(contributed.get(cursorColorId(index))).toBe(PARTICIPANT_COLORS[index]);
      expect(contributed.get(selectionColorId(index))).toBe(`${PARTICIPANT_COLORS[index] ?? ''}40`);
    }
  });
});
