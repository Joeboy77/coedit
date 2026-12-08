import type { PresenceState } from '@coedit/core';

export const FOLLOW_SETTLE_MS = 600;

export type FollowSignal =
  | { readonly kind: 'typed' }
  | { readonly kind: 'selected'; readonly byUser: boolean }
  | { readonly kind: 'scrolled' }
  | { readonly kind: 'switched'; readonly uri: string | null };

export interface FollowView {
  readonly settleUntil: number;
  readonly shownUri: string | null;
}

export function viewKey(state: PresenceState): string | null {
  if (state.fileId === null) {
    return null;
  }
  const head = state.selections[0]?.head ?? null;
  return JSON.stringify([state.fileId, state.visible?.start ?? null, head]);
}

export function stopsFollowing(signal: FollowSignal, view: FollowView, now: number): boolean {
  switch (signal.kind) {
    case 'typed':
      return true;
    case 'selected':
      return signal.byUser;
    case 'scrolled':
      return now >= view.settleUntil;
    case 'switched':
      return signal.uri !== null && signal.uri !== view.shownUri && now >= view.settleUntil;
  }
}
