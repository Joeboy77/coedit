import type { PresenceState } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import { FOLLOW_SETTLE_MS, stopsFollowing, viewKey } from '../../src/presence/followRules.js';

const position = (clock: number) => ({ item: { client: 1, clock }, assoc: 0 });

function state(overrides: Partial<PresenceState> = {}): PresenceState {
  return {
    user: { id: 'u1', name: 'Ama' },
    fileId: 'f1',
    selections: [{ anchor: position(1), head: position(2) }],
    visible: { start: position(0), end: position(9) },
    following: null,
    typingAt: null,
    ...overrides,
  };
}

describe('viewKey', () => {
  it('changes when the file, the top of the view or the cursor moves, and not otherwise', () => {
    const base = viewKey(state());
    expect(base).not.toBeNull();
    expect(viewKey(state({ typingAt: 5, following: 'u2' }))).toBe(base);
    expect(viewKey(state({ fileId: 'f2' }))).not.toBe(base);
    expect(viewKey(state({ visible: { start: position(3), end: position(9) } }))).not.toBe(base);
    expect(viewKey(state({ selections: [] }))).not.toBe(base);
    expect(viewKey(state({ fileId: null }))).toBeNull();
  });
});

describe('stopsFollowing', () => {
  const view = { settleUntil: 1_000, shownUri: 'file:///a.ts' };

  it('stops when you type or move the cursor yourself', () => {
    expect(stopsFollowing({ kind: 'typed' }, view, 0)).toBe(true);
    expect(stopsFollowing({ kind: 'selected', byUser: true }, view, 0)).toBe(true);
    expect(stopsFollowing({ kind: 'selected', byUser: false }, view, 5_000)).toBe(false);
  });

  it('ignores scrolling and editor switches caused by following itself', () => {
    expect(stopsFollowing({ kind: 'scrolled' }, view, 1_000 - 1)).toBe(false);
    expect(stopsFollowing({ kind: 'scrolled' }, view, 1_000)).toBe(true);
    expect(stopsFollowing({ kind: 'switched', uri: 'file:///b.ts' }, view, 500)).toBe(false);
    expect(stopsFollowing({ kind: 'switched', uri: 'file:///b.ts' }, view, 1_000)).toBe(true);
    expect(stopsFollowing({ kind: 'switched', uri: 'file:///a.ts' }, view, 5_000)).toBe(false);
    expect(stopsFollowing({ kind: 'switched', uri: null }, view, 5_000)).toBe(false);
    expect(FOLLOW_SETTLE_MS).toBeGreaterThan(0);
  });
});
