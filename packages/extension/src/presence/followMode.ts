import { Emitter, type PresenceState } from '@coedit/core';
import * as vscode from 'vscode';
import type { SharedText } from '../files/sharedTexts.js';
import { FOLLOW_SETTLE_MS, stopsFollowing, viewKey, type FollowSignal } from './followRules.js';
import { toAbsoluteIndex } from './positions.js';

export type FollowEnd = 'stopped' | 'moved' | 'left';

export interface FollowHost {
  readonly stateOf: (userId: string) => PresenceState | null;
  readonly ensure: (fileId: string, state: PresenceState) => Promise<SharedText | null>;
  readonly announce: (following: string | null) => void;
}

export class FollowMode implements vscode.Disposable {
  readonly onDidChange = new Emitter<{ following: string | null; end: FollowEnd | null }>();

  private target: string | null = null;
  private appliedKey: string | null = null;
  private shownUri: string | null = null;
  private settleUntil = 0;
  private applying: Promise<void> | null = null;
  private again = false;
  private readonly subscriptions: vscode.Disposable[];

  constructor(
    private readonly host: FollowHost,
    private readonly now: () => number = Date.now,
  ) {
    this.subscriptions = [
      vscode.window.onDidChangeTextEditorSelection((event) => {
        this.signal({
          kind: 'selected',
          byUser:
            event.kind === vscode.TextEditorSelectionChangeKind.Keyboard ||
            event.kind === vscode.TextEditorSelectionChangeKind.Mouse,
        });
      }),
      vscode.window.onDidChangeTextEditorVisibleRanges((event) => {
        if (event.textEditor === vscode.window.activeTextEditor) {
          this.signal({ kind: 'scrolled' });
        }
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.signal({ kind: 'switched', uri: editor?.document.uri.toString() ?? null });
      }),
    ];
  }

  get following(): string | null {
    return this.target;
  }

  follow(userId: string): boolean {
    if (this.host.stateOf(userId) === null) {
      return false;
    }
    this.target = userId;
    this.appliedKey = null;
    this.host.announce(userId);
    this.onDidChange.emit({ following: userId, end: null });
    this.refresh();
    return true;
  }

  stop(end: FollowEnd = 'stopped'): void {
    if (this.target === null) {
      return;
    }
    this.target = null;
    this.appliedKey = null;
    this.host.announce(null);
    this.onDidChange.emit({ following: null, end });
  }

  typed(): void {
    this.signal({ kind: 'typed' });
  }

  quiet(): void {
    if (this.target !== null && Number.isFinite(this.settleUntil)) {
      this.settleUntil = Math.max(this.settleUntil, this.now() + FOLLOW_SETTLE_MS);
    }
  }

  refresh(): void {
    const target = this.target;
    if (target === null) {
      return;
    }
    const state = this.host.stateOf(target);
    if (state === null) {
      this.stop('left');
      return;
    }
    const key = viewKey(state);
    if (key === null || key === this.appliedKey) {
      return;
    }
    if (this.applying !== null) {
      this.again = true;
      return;
    }
    this.applying = this.apply(target, state, key).finally(() => {
      this.applying = null;
      if (this.again) {
        this.again = false;
        this.refresh();
      }
    });
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.target = null;
    this.onDidChange.clear();
  }

  private signal(signal: FollowSignal): void {
    if (this.target === null || this.applying !== null) {
      return;
    }
    const view = { settleUntil: this.settleUntil, shownUri: this.shownUri };
    if (stopsFollowing(signal, view, this.now())) {
      this.stop('moved');
    }
  }

  private async apply(target: string, state: PresenceState, key: string): Promise<void> {
    if (state.fileId === null) {
      return;
    }
    const shared = await this.host.ensure(state.fileId, state);
    if (shared === null || this.target !== target) {
      return;
    }
    this.settleUntil = Number.POSITIVE_INFINITY;
    try {
      const document = await vscode.workspace.openTextDocument(shared.uri);
      const editor = await vscode.window.showTextDocument(document, { preview: true });
      if (this.target !== target) {
        return;
      }
      const top = state.visible === null ? null : toAbsoluteIndex(shared.text, state.visible.start);
      const headRelative = state.selections[0]?.head;
      const head = headRelative === undefined ? null : toAbsoluteIndex(shared.text, headRelative);
      if (top !== null) {
        const position = document.positionAt(top);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.AtTop);
      } else if (head !== null) {
        const position = document.positionAt(head);
        editor.revealRange(
          new vscode.Range(position, position),
          vscode.TextEditorRevealType.InCenterIfOutsideViewport,
        );
      }
      this.shownUri = shared.uri.toString();
      this.appliedKey = key;
    } finally {
      this.settleUntil = this.now() + FOLLOW_SETTLE_MS;
    }
  }
}
