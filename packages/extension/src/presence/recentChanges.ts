import {
  REMOTE_ORIGIN,
  type AppliedUpdate,
  type Emitter,
  type RelativePositionJson,
  type Unsubscribe,
} from '@coedit/core';
import * as vscode from 'vscode';
import type { SharedTextChange, SharedTexts } from '../files/sharedTexts.js';
import { COLOR_INDEXES, selectionColorId } from './colorIds.js';
import { toAbsoluteIndex, toRelativePosition } from './positions.js';

export const RECENT_CHANGE_MS = 3_000;
export const MAX_RECENT_CHANGES = 500;

interface PendingRange {
  readonly start: RelativePositionJson;
  readonly end: RelativePositionJson;
}

interface RecentChange extends PendingRange {
  readonly fileId: string;
  readonly userId: string;
  readonly until: number;
}

export interface RecentChangesOptions {
  readonly texts: SharedTexts;
  readonly applied: Emitter<AppliedUpdate>;
  readonly colorOf: (userId: string) => number;
  readonly enabled: () => boolean;
  readonly now?: () => number;
}

export class RecentChanges implements vscode.Disposable {
  private readonly types = COLOR_INDEXES.map((index) =>
    vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor(selectionColorId(index)),
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    }),
  );
  private readonly pending = new Map<string, PendingRange[]>();
  private changes: RecentChange[] = [];
  private readonly unsubscribes: Unsubscribe[];
  private readonly subscriptions: vscode.Disposable[];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;

  constructor(private readonly options: RecentChangesOptions) {
    this.now = options.now ?? Date.now;
    this.unsubscribes = [
      options.texts.onDidChangeText.on((change) => {
        this.collect(change);
      }),
      options.applied.on((event) => {
        this.attribute(event);
      }),
    ];
    this.subscriptions = [
      vscode.window.onDidChangeVisibleTextEditors(() => {
        this.render();
      }),
    ];
  }

  get active(): number {
    return this.changes.length;
  }

  dispose(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
    }
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    for (const type of this.types) {
      type.dispose();
    }
  }

  private collect(change: SharedTextChange): void {
    if (
      change.origin !== REMOTE_ORIGIN ||
      change.inserted.length === 0 ||
      !this.options.enabled()
    ) {
      if (this.changes.length > 0) {
        this.render();
      }
      return;
    }
    const shared = this.options.texts.get(change.fileId);
    if (shared === null) {
      return;
    }
    const ranges = this.pending.get(change.fileId) ?? [];
    for (const inserted of change.inserted) {
      ranges.push({
        start: toRelativePosition(shared.text, inserted.index),
        end: toRelativePosition(shared.text, inserted.index + inserted.length),
      });
    }
    this.pending.set(change.fileId, ranges);
  }

  private attribute(event: AppliedUpdate): void {
    const ranges = this.pending.get(event.docId);
    if (ranges === undefined) {
      return;
    }
    this.pending.delete(event.docId);
    const until = this.now() + RECENT_CHANGE_MS;
    this.changes.push(
      ...ranges.map((range) => ({ ...range, fileId: event.docId, userId: event.from, until })),
    );
    this.changes = this.changes.slice(-MAX_RECENT_CHANGES);
    this.render();
  }

  private render(): void {
    const now = this.now();
    this.changes = this.changes.filter((change) => change.until > now);
    for (const editor of vscode.window.visibleTextEditors) {
      const shared = this.options.texts.textAt(editor.document.uri);
      const byColor = new Map<number, vscode.Range[]>();
      for (const change of this.changes) {
        if (change.fileId !== shared?.fileId) {
          continue;
        }
        const start = toAbsoluteIndex(shared.text, change.start);
        const end = toAbsoluteIndex(shared.text, change.end);
        if (start === null || end === null || end <= start) {
          continue;
        }
        const color = this.options.colorOf(change.userId) % this.types.length;
        const ranges = byColor.get(color) ?? [];
        ranges.push(
          new vscode.Range(editor.document.positionAt(start), editor.document.positionAt(end)),
        );
        byColor.set(color, ranges);
      }
      this.types.forEach((type, color) => {
        editor.setDecorations(type, byColor.get(color) ?? []);
      });
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const next = this.changes.reduce(
      (soonest, change) => Math.min(soonest, change.until),
      Infinity,
    );
    if (Number.isFinite(next)) {
      this.timer = setTimeout(
        () => {
          this.timer = null;
          this.render();
        },
        Math.max(0, next - this.now()) + 10,
      );
    }
  }
}
