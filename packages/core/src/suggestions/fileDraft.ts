import * as Y from 'yjs';
import { Emitter } from '../emitter.js';
import { toAbsoluteIndex, toRelativePosition } from '../presence/positions.js';
import {
  applyDraftEdits,
  applyHunks,
  deltaEdits,
  draftToLive,
  liveToDraft,
  sortedHunks,
  wholeFileHunk,
  type Hunk,
} from './draftHunks.js';
import type { DraftSuggestion } from './suggestionRoom.js';

export const DRAFT_ORIGIN = Symbol('coedit.draft');
export const DRAFT_END_ASSOC = -1;

export interface ResolvedDraftSuggestion extends Hunk {
  readonly original: string;
  readonly stale: boolean;
}

function replaceAll(text: Y.Text, next: string, origin: unknown): void {
  const current = text.toJSON();
  if (current === next) {
    return;
  }
  const limit = Math.min(current.length, next.length);
  let prefix = 0;
  while (prefix < limit && current[prefix] === next[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    current[current.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const apply = (): void => {
    if (current.length - prefix - suffix > 0) {
      text.delete(prefix, current.length - prefix - suffix);
    }
    if (next.length - prefix - suffix > 0) {
      text.insert(prefix, next.slice(prefix, next.length - suffix));
    }
  };
  const doc = text.doc;
  if (doc === null) {
    apply();
  } else {
    doc.transact(apply, origin);
  }
}

export class FileDraft {
  readonly onDidEdit = new Emitter<undefined>();
  readonly onDidChange = new Emitter<undefined>();
  readonly draft: Y.Text;
  private readonly draftDoc = new Y.Doc();
  private suggestions: DraftSuggestion[];
  private readonly stopLive: () => void;
  private readonly stopDraft: () => void;
  private disposed = false;

  constructor(
    readonly fileId: string,
    private readonly live: Y.Text,
    private readonly newId: () => string,
    initial: readonly DraftSuggestion[] = [],
  ) {
    this.suggestions = [...initial];
    this.draft = this.draftDoc.getText('draft');
    const onLive = (): void => {
      this.render();
    };
    const onDraft = (event: Y.YTextEvent, transaction: Y.Transaction): void => {
      if (transaction.origin !== DRAFT_ORIGIN) {
        this.edited(event);
      }
    };
    live.observe(onLive);
    this.draft.observe(onDraft);
    this.stopLive = () => {
      live.unobserve(onLive);
    };
    this.stopDraft = () => {
      this.draft.unobserve(onDraft);
    };
    this.render();
  }

  list(): DraftSuggestion[] {
    return [...this.suggestions];
  }

  resolved(): ResolvedDraftSuggestion[] {
    const content = this.live.toJSON();
    const resolved: ResolvedDraftSuggestion[] = [];
    for (const suggestion of this.suggestions) {
      const from = toAbsoluteIndex(this.live, suggestion.start);
      const end = toAbsoluteIndex(this.live, suggestion.end);
      if (from === null || end === null) {
        continue;
      }
      const to = Math.max(from, end);
      resolved.push({
        id: suggestion.id,
        from,
        to,
        insert: suggestion.insert,
        original: suggestion.original,
        stale: content.slice(from, to) !== suggestion.original,
      });
    }
    return sortedHunks(content, resolved) as ResolvedDraftSuggestion[];
  }

  toLive(offset: number): number {
    return draftToLive(this.live.toJSON(), this.resolved(), offset);
  }

  toDraft(offset: number): number {
    return liveToDraft(this.live.toJSON(), this.resolved(), offset);
  }

  remove(ids: ReadonlySet<string>): void {
    const kept = this.suggestions.filter((suggestion) => !ids.has(suggestion.id));
    if (kept.length === this.suggestions.length) {
      return;
    }
    this.suggestions = kept;
    this.render();
    this.onDidChange.emit(undefined);
  }

  clear(): void {
    this.remove(new Set(this.suggestions.map((suggestion) => suggestion.id)));
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stopLive();
    this.stopDraft();
    this.draftDoc.destroy();
    this.onDidEdit.clear();
    this.onDidChange.clear();
  }

  private render(): void {
    if (this.disposed) {
      return;
    }
    replaceAll(this.draft, applyHunks(this.live.toJSON(), this.resolved()), DRAFT_ORIGIN);
    this.onDidChange.emit(undefined);
  }

  private edited(event: Y.YTextEvent): void {
    const content = this.live.toJSON();
    const before = this.resolved();
    let next = applyDraftEdits(content, before, deltaEdits(event.delta), this.newId);
    if (applyHunks(content, next) !== this.draft.toJSON()) {
      next = wholeFileHunk(content, this.draft.toJSON(), before[0]?.id ?? this.newId());
    }
    const previous = new Map(this.suggestions.map((suggestion) => [suggestion.id, suggestion]));
    const known = new Map(before.map((hunk) => [hunk.id, hunk]));
    this.suggestions = next.map((hunk) => {
      const old = known.get(hunk.id);
      const kept = previous.get(hunk.id);
      if (
        old !== undefined &&
        kept !== undefined &&
        old.from === hunk.from &&
        old.to === hunk.to &&
        old.insert === hunk.insert
      ) {
        return kept;
      }
      const start = toRelativePosition(this.live, hunk.from);
      return {
        id: hunk.id,
        start,
        end:
          hunk.from === hunk.to ? start : toRelativePosition(this.live, hunk.to, DRAFT_END_ASSOC),
        insert: hunk.insert,
        original: content.slice(hunk.from, hunk.to),
      };
    });
    this.onDidEdit.emit(undefined);
    this.onDidChange.emit(undefined);
  }
}
