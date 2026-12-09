import type { BoundDocument, DocumentChange } from '../../../src/binding/documentBinding.js';
import { applyEdits, type TextEdit } from '../../../src/binding/textEdits.js';

type ChangeListener = (changes: readonly DocumentChange[], version: number) => void;

interface PendingApply {
  readonly edits: readonly TextEdit[];
  readonly version: number;
  readonly resolve: (applied: boolean) => void;
  readonly reject: (error: Error) => void;
}

export interface FakeDocumentOptions {
  readonly echoAfterResolve?: boolean;
  readonly rejectEveryApply?: boolean;
  readonly throwOnApply?: boolean;
}

export class FakeDocument implements BoundDocument {
  version = 1;
  private listener: ChangeListener | null = null;
  private readonly pending: PendingApply[] = [];
  private readonly deferredEchoes: (() => void)[] = [];

  constructor(
    private text: string,
    private readonly options: FakeDocumentOptions = {},
  ) {}

  get pendingApplies(): number {
    return this.pending.length + this.deferredEchoes.length;
  }

  onChange(listener: ChangeListener): void {
    this.listener = listener;
  }

  getText(): string {
    return this.text;
  }

  applyEdits(edits: readonly TextEdit[]): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.pending.push({ edits, version: this.version, resolve, reject });
    });
  }

  reload(text: string): void {
    this.deliverEchoes();
    this.change([{ offset: 0, deleteLength: this.text.length, insertText: text }]);
  }

  typeAgainst(edit: (text: string) => TextEdit): void {
    this.deliverEchoes();
    this.change([edit(this.text)]);
  }

  type(offset: number, deleteLength: number, insert: string): void {
    this.typeMany([{ offset, deleteLength, insertText: insert }]);
  }

  typeMany(edits: readonly TextEdit[]): void {
    this.deliverEchoes();
    this.change(edits);
  }

  settleOne(): boolean {
    const deferred = this.deferredEchoes.shift();
    if (deferred !== undefined) {
      deferred();
      return true;
    }
    const next = this.pending.shift();
    if (next === undefined) {
      return false;
    }
    if (this.options.throwOnApply === true) {
      next.reject(new Error('apply failed'));
      return true;
    }
    if (this.options.rejectEveryApply === true || next.version !== this.version) {
      next.resolve(false);
      return true;
    }
    if (this.options.echoAfterResolve === true) {
      next.resolve(true);
      this.deferredEchoes.push(() => {
        this.change(next.edits);
      });
      return true;
    }
    this.change(next.edits);
    next.resolve(true);
    return true;
  }

  private deliverEchoes(): void {
    for (const echo of this.deferredEchoes.splice(0)) {
      echo();
    }
  }

  private change(edits: readonly TextEdit[]): void {
    this.text = applyEdits(this.text, edits);
    this.version += 1;
    const changes = [...edits]
      .sort((first, second) => second.offset - first.offset)
      .map((edit) => ({
        rangeOffset: edit.offset,
        rangeLength: edit.deleteLength,
        text: edit.insertText,
      }));
    this.listener?.(changes, this.version);
  }
}

export async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await Promise.resolve();
  }
}

export async function settleDocument(document: FakeDocument): Promise<void> {
  for (let round = 0; round < 1_000; round += 1) {
    await flushMicrotasks();
    if (!document.settleOne()) {
      await flushMicrotasks();
      if (document.pendingApplies === 0) {
        return;
      }
    }
  }
  throw new Error('Document did not settle.');
}
