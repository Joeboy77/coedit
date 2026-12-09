import { LOCAL_ORIGIN } from '@coedit/core';
import type * as Y from 'yjs';
import { diffEdits, mapEdits, type TextEdit } from './textEdits.js';

export interface DocumentChange {
  readonly rangeOffset: number;
  readonly rangeLength: number;
  readonly text: string;
}

export interface BoundDocument {
  readonly version: number;
  getText(): string;
  applyEdits(edits: readonly TextEdit[]): Promise<boolean>;
}

export type DriftReason = 'not_converging';

export interface EditExtent {
  readonly offset: number;
  readonly deleteLength: number;
}

export interface DocumentBindingOptions {
  readonly maxRounds?: number;
  readonly isLocked?: (edit: EditExtent) => boolean;
  readonly onDrift?: (reason: DriftReason) => void;
  readonly onTrace?: (event: string) => void;
}

export const DEFAULT_MAX_ROUNDS = 25;

function describeChanges(changes: readonly DocumentChange[]): string {
  return changes
    .map(
      (change) =>
        `${String(change.rangeOffset)}-${String(change.rangeLength)}+${String(change.text.length)}`,
    )
    .join(',');
}

type BindingState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'applying';
      readonly base: string;
      readonly target: string;
      readonly version: number;
    }
  | { readonly kind: 'awaiting-echo'; readonly target: string; readonly version: number }
  | { readonly kind: 'failed' }
  | { readonly kind: 'disposed' };

export class DocumentBinding {
  private state: BindingState = { kind: 'idle' };
  private rounds = 0;
  private readonly idleWaiters: (() => void)[] = [];
  private readonly observer: (event: Y.YTextEvent, transaction: Y.Transaction) => void;

  constructor(
    private readonly text: Y.Text,
    private readonly document: BoundDocument,
    private readonly options: DocumentBindingOptions = {},
  ) {
    this.observer = (_event, transaction) => {
      if (transaction.origin !== LOCAL_ORIGIN) {
        this.onRemoteChange();
      }
    };
    text.observe(this.observer);
    this.startApplying();
  }

  get isIdle(): boolean {
    return this.state.kind === 'idle';
  }

  get hasFailed(): boolean {
    return this.state.kind === 'failed';
  }

  handleDocumentChange(changes: readonly DocumentChange[], version: number): void {
    this.trace(`change v${String(version)} in ${this.state.kind}: ${describeChanges(changes)}`);
    switch (this.state.kind) {
      case 'idle':
        if (this.document.getText() !== this.text.toJSON()) {
          const allowed = changes.filter(
            (change) =>
              !this.isLocked({ offset: change.rangeOffset, deleteLength: change.rangeLength }),
          );
          this.applyLocalChanges(allowed);
          if (allowed.length !== changes.length) {
            this.startApplying();
          }
        }
        return;
      case 'awaiting-echo':
        if (version >= this.state.version + 1) {
          this.finish(this.state.target);
        }
        return;
      case 'applying':
      case 'failed':
      case 'disposed':
        return;
    }
  }

  whenIdle(): Promise<void> {
    if (this.state.kind !== 'applying' && this.state.kind !== 'awaiting-echo') {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  dispose(): void {
    if (this.state.kind === 'disposed') {
      return;
    }
    this.text.unobserve(this.observer);
    this.state = { kind: 'disposed' };
    this.releaseWaiters();
  }

  private applyLocalChanges(changes: readonly DocumentChange[]): void {
    const ordered = [...changes].sort((first, second) => second.rangeOffset - first.rangeOffset);
    this.transactLocally(() => {
      for (const change of ordered) {
        if (change.rangeLength > 0) {
          this.text.delete(change.rangeOffset, change.rangeLength);
        }
        if (change.text.length > 0) {
          this.text.insert(change.rangeOffset, change.text);
        }
      }
    });
  }

  private onRemoteChange(): void {
    if (this.state.kind === 'idle') {
      this.startApplying();
    }
  }

  private startApplying(): void {
    const base = this.document.getText();
    const target = this.text.toJSON();
    if (base === target) {
      this.becomeIdle();
      return;
    }
    if (this.rounds >= (this.options.maxRounds ?? DEFAULT_MAX_ROUNDS)) {
      this.state = { kind: 'failed' };
      this.releaseWaiters();
      this.options.onDrift?.('not_converging');
      return;
    }
    this.rounds += 1;
    const version = this.document.version;
    this.state = { kind: 'applying', base, target, version };
    this.trace(`apply v${String(version)}: ${String(base.length)} to ${String(target.length)}`);
    this.document.applyEdits(diffEdits(base, target)).then(
      (applied) => {
        this.onApplied(applied);
      },
      () => {
        this.onApplied(false);
      },
    );
  }

  private onApplied(applied: boolean): void {
    if (this.state.kind !== 'applying') {
      return;
    }
    const { base, target, version } = this.state;
    this.trace(`applied ${String(applied)} at v${String(this.document.version)}`);
    if (!applied) {
      this.finish(base);
    } else if (this.document.version > version) {
      this.finish(target);
    } else {
      this.state = { kind: 'awaiting-echo', target, version };
    }
  }

  private finish(base: string): void {
    this.state = { kind: 'idle' };
    const current = this.document.getText();
    const userEdits = current === this.text.toJSON() ? [] : diffEdits(base, current);
    this.trace(`finish with ${String(userEdits.length)} user edits`);
    if (userEdits.length > 0) {
      const remoteEdits = diffEdits(base, this.text.toJSON());
      this.applyToText(mapEdits(userEdits, remoteEdits).filter((edit) => !this.isLocked(edit)));
    }
    this.startApplying();
  }

  private applyToText(edits: readonly TextEdit[]): void {
    this.transactLocally(() => {
      for (const edit of [...edits].reverse()) {
        if (edit.deleteLength > 0) {
          this.text.delete(edit.offset, edit.deleteLength);
        }
        if (edit.insertText.length > 0) {
          this.text.insert(edit.offset, edit.insertText);
        }
      }
    });
  }

  private transactLocally(change: () => void): void {
    const doc = this.text.doc;
    if (doc === null) {
      change();
      return;
    }
    doc.transact(change, LOCAL_ORIGIN);
  }

  private isLocked(edit: EditExtent): boolean {
    return this.options.isLocked?.(edit) ?? false;
  }

  private trace(event: string): void {
    this.options.onTrace?.(event);
  }

  private becomeIdle(): void {
    this.state = { kind: 'idle' };
    this.rounds = 0;
    this.releaseWaiters();
  }

  private releaseWaiters(): void {
    for (const waiter of this.idleWaiters.splice(0)) {
      waiter();
    }
  }
}
