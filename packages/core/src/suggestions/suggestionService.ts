import { randomId, type GuestRole, type Role } from '@coedit/protocol';
import type * as Y from 'yjs';
import { Emitter, type Unsubscribe } from '../emitter.js';
import { decodeFilePayload, encodeFilePayload } from '../files/fileMessages.js';
import type { OffsetRange } from '../locks/lockRoom.js';
import type { EditSpan } from '../locks/lockRoom.js';
import { AcceptedSuggestion } from '../origins.js';
import { toAbsoluteIndex } from '../presence/positions.js';
import type { ReceivedMessage, RoomClient } from '../roomClient.js';
import { ROOM_MAPS, setSuggestEveryone } from '../roomDocument.js';
import { FileDraft } from './fileDraft.js';
import {
  applySuggestionSet,
  canRejectSuggestion,
  canReviewSuggestions,
  readSuggesters,
  readSuggestions,
  writeSuggester,
  writeSuggestions,
  type DraftSuggestion,
  type Suggester,
  type Suggestion,
  type SuggestionActor,
  type SuggestionError,
  type SuggestionOperation,
  type SuggestionOutcome,
} from './suggestionRoom.js';

export const SUGGESTION_TIMEOUT_MS = 15_000;
export const SUGGESTION_SEND_DELAY_MS = 300;

export type SuggestionClient = Pick<
  RoomClient,
  'send' | 'onMessage' | 'roleOf' | 'profileOf' | 'participants' | 'onParticipantJoined'
>;

export interface SuggestionOptions {
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly client: SuggestionClient;
  readonly userId: string;
  readonly displayName: string;
  readonly textOf: (fileId: string) => Y.Text | null;
  readonly now?: () => number;
  readonly newId?: () => string;
}

export interface SuggestionService {
  readonly onDidChange: Emitter<undefined>;
  readonly onDidChangeMode: Emitter<boolean>;
  readonly userId: string;
  readonly role: Role | null;
  readonly suggesting: boolean;
  readonly everyone: boolean;
  suggestions(): Map<string, Suggestion>;
  rangeOf(suggestion: Suggestion): OffsetRange | null;
  isStale(suggestion: Suggestion): boolean;
  isSuggesting(userId: string): boolean;
  canReview(): boolean;
  draftOf(fileId: string): FileDraft | null;
  request(operation: SuggestionOperation): Promise<SuggestionOutcome>;
  dispose(): void;
}

export function suggestionRange(text: Y.Text, suggestion: Suggestion): OffsetRange | null {
  const from = toAbsoluteIndex(text, suggestion.start);
  const end = toAbsoluteIndex(text, suggestion.end);
  return from === null || end === null ? null : { from, to: Math.max(from, end) };
}

abstract class RoomSuggestions implements SuggestionService {
  readonly onDidChange = new Emitter<undefined>();
  readonly onDidChangeMode = new Emitter<boolean>();
  protected readonly unsubscribes: Unsubscribe[] = [];
  protected disposed = false;
  private suggestingNow: boolean;

  constructor(protected readonly options: SuggestionOptions) {
    this.suggestingNow = this.isSuggesting(options.userId);
    for (const name of [ROOM_MAPS.suggestions, ROOM_MAPS.suggesters, ROOM_MAPS.meta]) {
      const map = options.roomDoc.getMap<unknown>(name);
      const observer = (_event: Y.YMapEvent<unknown>, transaction: Y.Transaction): void => {
        if (!this.disposed) {
          this.changed(name, transaction.local);
        }
      };
      map.observe(observer);
      this.unsubscribes.push(() => {
        map.unobserve(observer);
      });
    }
    this.unsubscribes.push(
      options.client.onMessage.on((message) => {
        if (message.docId === options.roomId && !this.disposed) {
          this.receive(message);
        }
      }),
    );
  }

  get userId(): string {
    return this.options.userId;
  }

  get role(): Role | null {
    return this.options.client.roleOf(this.options.userId);
  }

  get suggesting(): boolean {
    return this.suggestingNow;
  }

  get everyone(): boolean {
    return this.options.roomDoc.getMap<unknown>(ROOM_MAPS.meta).get('suggestEveryone') === true;
  }

  suggestions(): Map<string, Suggestion> {
    return readSuggestions(this.options.roomDoc);
  }

  rangeOf(suggestion: Suggestion): OffsetRange | null {
    const text = this.options.textOf(suggestion.fileId);
    return text === null ? null : suggestionRange(text, suggestion);
  }

  isStale(suggestion: Suggestion): boolean {
    const text = this.options.textOf(suggestion.fileId);
    const range = this.rangeOf(suggestion);
    return (
      text === null ||
      range === null ||
      text.toJSON().slice(range.from, range.to) !== suggestion.original
    );
  }

  isSuggesting(userId: string): boolean {
    return readSuggesters(this.options.roomDoc).has(userId);
  }

  canReview(): boolean {
    const role = this.role;
    return role !== null && canReviewSuggestions({ role, suggesting: this.suggesting });
  }

  draftOf(_fileId: string): FileDraft | null {
    return null;
  }

  abstract request(operation: SuggestionOperation): Promise<SuggestionOutcome>;

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.onDidChange.clear();
    this.onDidChangeMode.clear();
  }

  protected changed(_name: string, _local: boolean): void {
    const suggesting = this.isSuggesting(this.options.userId);
    if (suggesting !== this.suggestingNow) {
      this.suggestingNow = suggesting;
      this.onDidChangeMode.emit(suggesting);
    }
    this.onDidChange.emit(undefined);
  }

  protected actorOf(userId: string, role: Role): SuggestionActor {
    return {
      userId,
      name:
        userId === this.options.userId
          ? this.options.displayName
          : (this.options.client.profileOf(userId)?.name ?? 'Guest'),
      role,
      suggesting: this.isSuggesting(userId),
    };
  }

  protected abstract receive(message: ReceivedMessage): void;
}

export interface HostSuggestionOptions extends SuggestionOptions {
  readonly load: (fileId: string) => Promise<Y.Text | null>;
  readonly setRole: (userId: string, role: GuestRole) => void;
  readonly credit: (fileId: string, authorId: string) => void;
  readonly locked?: (userId: string, fileId: string, edit: EditSpan) => boolean;
  readonly flush?: () => void;
}

export interface SuggestionAccepted {
  readonly suggestion: Suggestion;
  readonly reviewerId: string;
}

export class HostSuggestions extends RoomSuggestions {
  readonly onDidAccept = new Emitter<SuggestionAccepted>();
  private current: Map<string, Suggestion>;
  private suggesters: Map<string, Suggester>;
  private readonly closed = new Set<string>();
  private work: Promise<unknown> = Promise.resolve();

  constructor(private readonly host: HostSuggestionOptions) {
    super(host);
    this.current = readSuggestions(host.roomDoc);
    this.suggesters = readSuggesters(host.roomDoc);
  }

  override dispose(): void {
    super.dispose();
    this.onDidAccept.clear();
  }

  override get role(): Role {
    return 'host';
  }

  override canReview(): boolean {
    return true;
  }

  request(operation: SuggestionOperation): Promise<SuggestionOutcome> {
    return this.queue(() => this.apply(operation, this.actorOf(this.options.userId, 'host')));
  }

  suggestAs(
    author: { readonly userId: string; readonly name: string },
    fileId: string,
    drafts: readonly DraftSuggestion[],
  ): Promise<SuggestionOutcome> {
    return this.queue(async () => {
      const kept: DraftSuggestion[] = [...this.current]
        .filter(([, item]) => item.authorId === author.userId && item.fileId === fileId)
        .map(([id, item]) => ({
          id,
          start: item.start,
          end: item.end,
          insert: item.insert,
          original: item.original,
        }));
      const outcome = await this.apply(
        { kind: 'set', fileId, suggestions: [...kept, ...drafts] },
        { userId: author.userId, name: author.name, role: 'editor', suggesting: true },
      );
      this.host.flush?.();
      return outcome.ok
        ? { ok: true, ids: outcome.ids.filter((id) => drafts.some((draft) => draft.id === id)) }
        : outcome;
    });
  }

  setSuggesting(userId: string, on: boolean, byRoom = false): void {
    if (this.disposed || userId === this.options.userId) {
      return;
    }
    if (on) {
      this.suggesters.set(userId, { byRoom });
    } else {
      this.suggesters.delete(userId);
    }
    writeSuggester(this.options.roomDoc, userId, on ? { byRoom } : null);
    this.host.flush?.();
    this.host.setRole(userId, on ? 'viewer' : 'editor');
  }

  setEveryone(on: boolean): void {
    if (this.disposed) {
      return;
    }
    setSuggestEveryone(this.options.roomDoc, on);
    if (on) {
      for (const userId of this.options.client.participants.keys()) {
        if (
          userId !== this.options.userId &&
          this.options.client.roleOf(userId) === 'editor' &&
          !this.suggesters.has(userId)
        ) {
          this.setSuggesting(userId, true, true);
        }
      }
      return;
    }
    for (const [userId, suggester] of [...this.suggesters]) {
      if (suggester.byRoom) {
        this.setSuggesting(userId, false);
      }
    }
  }

  admit(userId: string, role: GuestRole, suggest: boolean): GuestRole {
    const viaRoom = role === 'editor' && this.everyone;
    if (!suggest && !viaRoom) {
      if (this.suggesters.delete(userId)) {
        writeSuggester(this.options.roomDoc, userId, null);
      }
      return role;
    }
    const byRoom = !suggest;
    this.suggesters.set(userId, { byRoom });
    writeSuggester(this.options.roomDoc, userId, { byRoom });
    this.host.flush?.();
    return 'viewer';
  }

  protected override changed(name: string, local: boolean): void {
    if (!local && name === ROOM_MAPS.suggestions) {
      writeSuggestions(this.options.roomDoc, this.current);
      return;
    }
    if (!local && name === ROOM_MAPS.suggesters) {
      const map = this.options.roomDoc.getMap<unknown>(ROOM_MAPS.suggesters);
      this.options.roomDoc.transact(() => {
        for (const userId of [...map.keys()]) {
          if (!this.suggesters.has(userId)) {
            map.delete(userId);
          }
        }
        for (const [userId, suggester] of this.suggesters) {
          writeSuggester(this.options.roomDoc, userId, suggester);
        }
      });
      return;
    }
    super.changed(name, local);
  }

  protected receive(message: ReceivedMessage): void {
    if (message.type !== 'suggest-op') {
      return;
    }
    const payload = decodeFilePayload('suggest-op', message.payload);
    const role = this.options.client.roleOf(message.from);
    if (payload === null || role === null) {
      return;
    }
    const actor = this.actorOf(message.from, role);
    void this.queue(() => this.apply(payload.operation, actor)).then((outcome) => {
      if (this.disposed) {
        return;
      }
      this.host.flush?.();
      this.options.client.send(
        'suggest-result',
        this.options.roomId,
        encodeFilePayload('suggest-result', { requestId: payload.requestId, ...outcome }),
        message.from,
      );
    });
  }

  private queue(task: () => Promise<SuggestionOutcome>): Promise<SuggestionOutcome> {
    const run = this.work.then(task, task);
    this.work = run.catch(() => undefined);
    return run;
  }

  private async apply(
    operation: SuggestionOperation,
    actor: SuggestionActor,
  ): Promise<SuggestionOutcome> {
    if (this.disposed) {
      return { ok: false, error: 'not_found' };
    }
    switch (operation.kind) {
      case 'set': {
        if ((await this.host.load(operation.fileId)) === null) {
          return { ok: false, error: 'not_found' };
        }
        const result = applySuggestionSet(
          this.current,
          operation,
          actor,
          this.closed,
          (this.options.now ?? Date.now)(),
        );
        this.current = result.suggestions;
        writeSuggestions(this.options.roomDoc, this.current);
        return result.outcome;
      }
      case 'reject':
        return this.reject(operation.ids, actor);
      case 'accept':
        return this.accept(operation.ids, actor);
    }
  }

  private reject(ids: readonly string[], actor: SuggestionActor): SuggestionOutcome {
    const rejected: string[] = [];
    let error: SuggestionError | null = null;
    for (const id of ids) {
      const suggestion = this.current.get(id);
      if (suggestion === undefined) {
        error ??= 'not_found';
      } else if (!canRejectSuggestion(actor, suggestion)) {
        error ??= 'forbidden';
      } else {
        this.current.delete(id);
        this.closed.add(id);
        rejected.push(id);
      }
    }
    writeSuggestions(this.options.roomDoc, this.current);
    return rejected.length > 0 || error === null
      ? { ok: true, ids: rejected }
      : { ok: false, error };
  }

  private async accept(ids: readonly string[], actor: SuggestionActor): Promise<SuggestionOutcome> {
    if (!canReviewSuggestions(actor)) {
      return { ok: false, error: 'forbidden' };
    }
    const accepted: string[] = [];
    let error: SuggestionError | null = null;
    for (const id of ids) {
      const suggestion = this.current.get(id);
      const text = suggestion === undefined ? null : await this.host.load(suggestion.fileId);
      if (this.disposed) {
        return { ok: false, error: 'not_found' };
      }
      const range =
        suggestion === undefined || text === null ? null : suggestionRange(text, suggestion);
      if (suggestion === undefined || text === null || range === null) {
        error ??= 'not_found';
        continue;
      }
      if (text.toJSON().slice(range.from, range.to) !== suggestion.original) {
        error ??= 'stale';
        continue;
      }
      const edit = {
        offset: range.from,
        deleteLength: range.to - range.from,
      };
      if (this.host.locked?.(actor.userId, suggestion.fileId, edit) === true) {
        error ??= 'forbidden';
        continue;
      }
      this.current.delete(id);
      this.closed.add(id);
      writeSuggestions(this.options.roomDoc, this.current);
      this.host.flush?.();
      const replace = (): void => {
        if (range.to > range.from) {
          text.delete(range.from, range.to - range.from);
        }
        if (suggestion.insert.length > 0) {
          text.insert(range.from, suggestion.insert);
        }
      };
      if (text.doc === null) {
        replace();
      } else {
        text.doc.transact(replace, new AcceptedSuggestion(suggestion.authorId));
      }
      this.host.credit(suggestion.fileId, suggestion.authorId);
      this.onDidAccept.emit({ suggestion, reviewerId: actor.userId });
      accepted.push(id);
    }
    return accepted.length > 0 || error === null
      ? { ok: true, ids: accepted }
      : { ok: false, error };
  }
}

interface Pending {
  readonly resolve: (outcome: SuggestionOutcome) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface GuestSuggestionOptions extends SuggestionOptions {
  readonly hostUserId: string;
  readonly timeoutMs?: number;
  readonly sendDelayMs?: number;
  readonly onSendFailed?: (error: SuggestionError | 'timeout') => void;
}

export class GuestSuggestions extends RoomSuggestions {
  private readonly pending = new Map<string, Pending>();
  private readonly drafts = new Map<string, FileDraft>();
  private readonly draftStops = new Map<string, Unsubscribe[]>();
  private readonly sendTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly acknowledged = new Set<string>();

  constructor(private readonly guest: GuestSuggestionOptions) {
    super(guest);
    this.unsubscribes.push(
      guest.client.onParticipantJoined.on((userId) => {
        if (userId === guest.hostUserId) {
          for (const fileId of this.drafts.keys()) {
            this.scheduleSend(fileId);
          }
        }
      }),
    );
  }

  override draftOf(fileId: string): FileDraft | null {
    return this.drafts.get(fileId) ?? null;
  }

  ensureDraft(fileId: string, live: Y.Text): FileDraft {
    const existing = this.drafts.get(fileId);
    if (existing !== undefined) {
      return existing;
    }
    const mine = [...this.suggestions()]
      .filter(
        ([, suggestion]) =>
          suggestion.authorId === this.options.userId && suggestion.fileId === fileId,
      )
      .map(([id, suggestion]) => ({
        id,
        start: suggestion.start,
        end: suggestion.end,
        insert: suggestion.insert,
        original: suggestion.original,
      }));
    const draft = new FileDraft(fileId, live, this.options.newId ?? (() => randomId()), mine);
    this.drafts.set(fileId, draft);
    this.draftStops.set(fileId, [
      draft.onDidEdit.on(() => {
        this.scheduleSend(fileId);
      }),
      draft.onDidChange.on(() => {
        this.onDidChange.emit(undefined);
      }),
    ]);
    return draft;
  }

  flushDrafts(): void {
    for (const fileId of [...this.sendTimers.keys()]) {
      this.sendNow(fileId);
    }
  }

  closeDrafts(): void {
    this.flushDrafts();
    for (const [fileId, draft] of this.drafts) {
      for (const stop of this.draftStops.get(fileId) ?? []) {
        stop();
      }
      draft.dispose();
    }
    this.drafts.clear();
    this.draftStops.clear();
  }

  request(operation: SuggestionOperation): Promise<SuggestionOutcome> {
    const requestId = (this.options.newId ?? (() => randomId()))();
    return new Promise<SuggestionOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('The host did not answer. Try again in a moment.'));
      }, this.guest.timeoutMs ?? SUGGESTION_TIMEOUT_MS);
      this.pending.set(requestId, { resolve, reject, timer });
      this.options.client.send(
        'suggest-op',
        this.options.roomId,
        encodeFilePayload('suggest-op', { requestId, operation }),
        this.guest.hostUserId,
      );
    });
  }

  override dispose(): void {
    for (const timer of this.sendTimers.values()) {
      clearTimeout(timer);
    }
    this.sendTimers.clear();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('The session ended before the host answered.'));
    }
    this.pending.clear();
    for (const [fileId, draft] of this.drafts) {
      for (const stop of this.draftStops.get(fileId) ?? []) {
        stop();
      }
      draft.dispose();
    }
    this.drafts.clear();
    super.dispose();
  }

  protected override changed(name: string, local: boolean): void {
    if (name === ROOM_MAPS.suggestions) {
      this.reconcile();
    }
    super.changed(name, local);
  }

  protected receive(message: ReceivedMessage): void {
    if (message.type !== 'suggest-result' || message.from !== this.guest.hostUserId) {
      return;
    }
    const payload = decodeFilePayload('suggest-result', message.payload);
    const pending = payload === null ? undefined : this.pending.get(payload.requestId);
    if (payload === null || pending === undefined) {
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(payload.requestId);
    pending.resolve(
      payload.ok ? { ok: true, ids: payload.ids } : { ok: false, error: payload.error },
    );
  }

  private reconcile(): void {
    const present = this.suggestions();
    const gone = new Set<string>();
    for (const [id, suggestion] of present) {
      if (suggestion.authorId === this.options.userId) {
        this.acknowledged.add(id);
      }
    }
    for (const id of [...this.acknowledged]) {
      if (!present.has(id)) {
        this.acknowledged.delete(id);
        gone.add(id);
      }
    }
    if (gone.size > 0) {
      for (const draft of this.drafts.values()) {
        draft.remove(gone);
      }
    }
  }

  private scheduleSend(fileId: string): void {
    const existing = this.sendTimers.get(fileId);
    if (existing !== undefined) {
      clearTimeout(existing);
    }
    this.sendTimers.set(
      fileId,
      setTimeout(() => {
        this.sendNow(fileId);
      }, this.guest.sendDelayMs ?? SUGGESTION_SEND_DELAY_MS),
    );
  }

  private sendNow(fileId: string): void {
    const timer = this.sendTimers.get(fileId);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    this.sendTimers.delete(fileId);
    const draft = this.drafts.get(fileId);
    if (draft === undefined || this.disposed) {
      return;
    }
    this.request({ kind: 'set', fileId, suggestions: draft.list() }).then(
      (outcome) => {
        if (!outcome.ok) {
          this.guest.onSendFailed?.(outcome.error);
        }
      },
      () => {
        this.guest.onSendFailed?.('timeout');
      },
    );
  }
}
