import { randomId, type Role } from '@coedit/protocol';
import type * as Y from 'yjs';
import { Emitter, type Unsubscribe } from '../emitter.js';
import { decodeFilePayload, encodeFilePayload } from '../files/fileMessages.js';
import type { PresenceState } from '../presence/presenceState.js';
import type { ReceivedMessage, RoomClient } from '../roomClient.js';
import { ROOM_MAPS } from '../roomDocument.js';
import { readSuggesters } from '../suggestions/suggestionRoom.js';
import {
  aiAskSchema,
  describeFileChange,
  MAX_AI_FILE_CHANGES,
  MAX_AI_MESSAGES,
  MAX_AI_TEXT,
  mayAsk,
  RateLimit,
  readAiFiles,
  readAiMessages,
  readAiState,
  writeAiRoom,
  type AiAskers,
  type AiAskInput,
  type AiFileChange,
  type AiMessage,
  type AiOutcome,
  type AiState,
} from './aiRoom.js';

export const AI_TIMEOUT_MS = 15_000;

export type AiClient = Pick<RoomClient, 'send' | 'onMessage' | 'roleOf' | 'profileOf'>;

export interface AiOptions {
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly client: AiClient;
  readonly userId: string;
  readonly hostUserId: string;
  readonly newId?: () => string;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

export interface AiAsk extends AiAskInput {
  readonly askId: string;
  readonly userId: string;
  readonly name: string;
  readonly threadId: string | null;
}

export interface AiReply {
  readonly text: string;
  readonly fileId: string | null;
  readonly suggestionIds: readonly string[];
}

export interface AiHandler {
  answer(ask: AiAsk, state: AiState): Promise<AiReply>;
  applyFile(change: AiFileChange, state: AiState): Promise<string | null>;
}

export interface AiService {
  readonly onDidChange: Emitter<undefined>;
  readonly userId: string;
  state(): AiState | null;
  messages(): [string, AiMessage][];
  canAsk(): boolean;
  canReview(): boolean;
  files(): Map<string, AiFileChange>;
  ask(input: AiAskInput): Promise<AiOutcome>;
  decide(id: string, accept: boolean): Promise<AiOutcome>;
  dispose(): void;
}

export interface HostAiOptions extends AiOptions {
  readonly displayName: string;
  readonly limit: () => number;
}

abstract class RoomAi implements AiService {
  readonly onDidChange = new Emitter<undefined>();
  protected readonly unsubscribes: Unsubscribe[] = [];
  protected disposed = false;

  constructor(protected readonly options: AiOptions) {
    for (const name of [ROOM_MAPS.ai, ROOM_MAPS.aiChat, ROOM_MAPS.suggesters]) {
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

  state(): AiState | null {
    return readAiState(this.options.roomDoc);
  }

  messages(): [string, AiMessage][] {
    return readAiMessages(this.options.roomDoc);
  }

  canAsk(): boolean {
    return this.allowed(this.options.userId);
  }

  canReview(): boolean {
    return this.reviewer(this.options.userId);
  }

  files(): Map<string, AiFileChange> {
    return readAiFiles(this.options.roomDoc);
  }

  abstract ask(input: AiAskInput): Promise<AiOutcome>;

  abstract decide(id: string, accept: boolean): Promise<AiOutcome>;

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.onDidChange.clear();
  }

  protected allowed(userId: string): boolean {
    const role: Role | null =
      userId === this.options.hostUserId ? 'host' : this.options.client.roleOf(userId);
    return mayAsk(
      this.state(),
      userId,
      this.options.hostUserId,
      role,
      readSuggesters(this.options.roomDoc).has(userId),
    );
  }

  protected reviewer(userId: string): boolean {
    if (userId === this.options.hostUserId) {
      return true;
    }
    return (
      this.state() !== null &&
      this.options.client.roleOf(userId) === 'editor' &&
      !readSuggesters(this.options.roomDoc).has(userId)
    );
  }

  protected changed(_name: string, _local: boolean): void {
    this.onDidChange.emit(undefined);
  }

  protected abstract receive(message: ReceivedMessage): void;
}

interface Queued {
  readonly ask: AiAsk;
}

export class HostAiRoom extends RoomAi {
  readonly onDidAsk = new Emitter<AiAsk>();
  private current: AiState | null = null;
  private chat = new Map<string, AiMessage>();
  private changes = new Map<string, AiFileChange>();
  private handler: AiHandler | null = null;
  private readonly limits: RateLimit;
  private readonly waiting = new Set<string>();
  private readonly queue: Queued[] = [];
  private running = false;

  constructor(private readonly host: HostAiOptions) {
    super(host);
    this.limits = new RateLimit(host.limit);
    this.write();
  }

  override state(): AiState | null {
    return this.current;
  }

  override files(): Map<string, AiFileChange> {
    return new Map(this.changes);
  }

  propose(askId: string, changes: readonly Omit<AiFileChange, 'askId' | 'at'>[]): string[] {
    if (this.current === null) {
      return [];
    }
    const ids: string[] = [];
    for (const change of changes) {
      if (this.changes.size >= MAX_AI_FILE_CHANGES) {
        break;
      }
      const id = this.newId();
      this.changes.set(id, { ...change, askId, at: this.now() });
      ids.push(id);
    }
    this.write();
    return ids;
  }

  decide(id: string, accept: boolean): Promise<AiOutcome> {
    return this.review(this.options.userId, id, accept);
  }

  setHandler(handler: AiHandler | null): void {
    this.handler = handler;
  }

  invite(model: string, name: string, askers: AiAskers = 'editors'): AiState {
    const state: AiState = {
      aiId: this.newId(),
      name,
      model,
      direct: false,
      askers,
      busy: false,
      presence: null,
      joinedAt: this.now(),
    };
    this.current = state;
    this.chat.clear();
    this.changes.clear();
    this.write();
    return state;
  }

  remove(): void {
    this.current = null;
    this.chat.clear();
    this.changes.clear();
    this.queue.length = 0;
    this.waiting.clear();
    this.write();
  }

  update(change: Partial<Pick<AiState, 'direct' | 'askers' | 'busy' | 'presence'>>): void {
    if (this.current === null) {
      return;
    }
    this.current = { ...this.current, ...change };
    this.write();
  }

  setPresence(presence: PresenceState | null): void {
    this.update({ presence });
  }

  canAskAs(userId: string): boolean {
    return this.allowed(userId);
  }

  ask(input: AiAskInput): Promise<AiOutcome> {
    return Promise.resolve(this.accept(this.options.userId, input, null));
  }

  askFromComment(userId: string, input: AiAskInput, threadId: string): AiOutcome {
    return this.accept(userId, input, threadId);
  }

  protected override changed(name: string, local: boolean): void {
    if (!local && (name === ROOM_MAPS.ai || name === ROOM_MAPS.aiChat)) {
      this.write();
      return;
    }
    super.changed(name, local);
  }

  protected receive(message: ReceivedMessage): void {
    if (message.type === 'ai-file') {
      const payload = decodeFilePayload('ai-file', message.payload);
      if (payload !== null) {
        void this.review(message.from, payload.id, payload.accept).then((outcome) => {
          this.answerRequest(message.from, payload.requestId, outcome);
        });
      }
      return;
    }
    if (message.type !== 'ai-ask') {
      return;
    }
    const payload = decodeFilePayload('ai-ask', message.payload);
    if (payload === null) {
      return;
    }
    this.answerRequest(
      message.from,
      payload.requestId,
      this.accept(message.from, payload.ask, null),
    );
  }

  private answerRequest(to: string, requestId: string, outcome: AiOutcome): void {
    if (this.disposed) {
      return;
    }
    this.options.client.send(
      'ai-result',
      this.options.roomId,
      encodeFilePayload(
        'ai-result',
        outcome.ok
          ? { requestId, ok: true, askId: outcome.askId }
          : { requestId, ok: false, error: outcome.error },
      ),
      to,
    );
  }

  private async review(userId: string, id: string, accept: boolean): Promise<AiOutcome> {
    const state = this.current;
    if (state === null || this.disposed) {
      return { ok: false, error: 'no_ai' };
    }
    if (!this.reviewer(userId)) {
      return { ok: false, error: 'forbidden' };
    }
    const change = this.changes.get(id);
    if (change === undefined) {
      return { ok: false, error: 'not_found' };
    }
    this.changes.delete(id);
    this.write();
    const who = this.nameOf(userId);
    const what = describeFileChange(change);
    if (!accept) {
      this.notice(state, change.askId, `${who} declined: ${what}.`);
      return { ok: true, askId: id };
    }
    const handler = this.handler;
    const failure =
      handler === null
        ? 'The AI is not connected right now.'
        : await handler
            .applyFile(change, state)
            .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    if (failure !== null) {
      this.notice(state, change.askId, `Could not ${what}: ${failure}`);
      return { ok: false, error: 'failed' };
    }
    this.notice(state, change.askId, `${who} accepted: ${what}.`);
    return { ok: true, askId: id };
  }

  notice(state: AiState, askId: string, text: string): void {
    if (!this.present(state.aiId)) {
      return;
    }
    this.post(this.newId(), {
      kind: 'notice',
      authorId: state.aiId,
      name: state.name,
      text: clipText(text),
      at: this.now(),
      askId,
      fileId: null,
      suggestionIds: [],
    });
  }

  private nameOf(userId: string): string {
    return userId === this.options.userId
      ? this.host.displayName
      : (this.options.client.profileOf(userId)?.name ?? 'Guest');
  }

  private accept(userId: string, raw: AiAskInput, threadId: string | null): AiOutcome {
    const state = this.current;
    if (state === null || this.disposed) {
      return { ok: false, error: 'no_ai' };
    }
    const parsed = aiAskSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, error: 'too_long' };
    }
    if (!this.allowed(userId)) {
      return { ok: false, error: 'forbidden' };
    }
    if (this.waiting.has(userId)) {
      return { ok: false, error: 'busy' };
    }
    if (userId !== this.options.hostUserId && !this.limits.take(userId, this.now())) {
      return { ok: false, error: 'rate_limited' };
    }
    const askId = this.newId();
    const name = this.nameOf(userId);
    const ask: AiAsk = { ...parsed.data, askId, userId, name, threadId };
    this.waiting.add(userId);
    this.post(askId, {
      kind: 'ask',
      authorId: userId,
      name,
      text: ask.text,
      at: this.now(),
      askId,
      fileId: ask.fileId,
      suggestionIds: [],
    });
    this.queue.push({ ask });
    this.onDidAsk.emit(ask);
    void this.drain();
    return { ok: true, askId };
  }

  private async drain(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      for (let next = this.queue.shift(); next !== undefined; next = this.queue.shift()) {
        await this.run(next.ask);
      }
    } finally {
      this.running = false;
    }
  }

  private async run(ask: AiAsk): Promise<void> {
    const state = this.current;
    const handler = this.handler;
    if (state === null || this.disposed) {
      this.waiting.delete(ask.userId);
      return;
    }
    this.update({ busy: true });
    let reply: AiReply | null = null;
    let failure: string | null = null;
    try {
      if (handler === null) {
        throw new Error('The AI is not connected right now.');
      }
      reply = await handler.answer(ask, state);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    this.waiting.delete(ask.userId);
    if (!this.present(state.aiId)) {
      return;
    }
    this.post(this.newId(), {
      kind: reply === null ? 'error' : 'reply',
      authorId: state.aiId,
      name: state.name,
      text: clipText(reply?.text ?? failure ?? 'Something went wrong.'),
      at: this.now(),
      askId: ask.askId,
      fileId: reply?.fileId ?? null,
      suggestionIds: [...(reply?.suggestionIds ?? [])].slice(0, 50),
    });
    this.update({ busy: this.queue.length > 0 });
  }

  private present(aiId: string): boolean {
    return !this.disposed && this.current?.aiId === aiId;
  }

  private post(id: string, message: AiMessage): void {
    this.chat.set(id, message);
    while (this.chat.size > MAX_AI_MESSAGES) {
      const oldest = [...this.chat].sort(([, left], [, right]) => left.at - right.at)[0];
      if (oldest === undefined) {
        break;
      }
      this.chat.delete(oldest[0]);
    }
    this.write();
  }

  private write(): void {
    if (this.disposed) {
      return;
    }
    writeAiRoom(this.options.roomDoc, this.current, this.chat, this.changes);
  }

  private newId(): string {
    return (this.options.newId ?? (() => randomId()))();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

function clipText(text: string): string {
  const trimmed = text.trim();
  const shown = trimmed.length === 0 ? 'The AI gave an empty answer.' : trimmed;
  return shown.length <= MAX_AI_TEXT ? shown : `${shown.slice(0, MAX_AI_TEXT - 1)}…`;
}

interface Pending {
  readonly resolve: (outcome: AiOutcome) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class GuestAiRoom extends RoomAi {
  private readonly pending = new Map<string, Pending>();

  ask(input: AiAskInput): Promise<AiOutcome> {
    return this.send((requestId) => {
      this.options.client.send(
        'ai-ask',
        this.options.roomId,
        encodeFilePayload('ai-ask', { requestId, ask: input }),
        this.options.hostUserId,
      );
    });
  }

  decide(id: string, accept: boolean): Promise<AiOutcome> {
    return this.send((requestId) => {
      this.options.client.send(
        'ai-file',
        this.options.roomId,
        encodeFilePayload('ai-file', { requestId, id, accept }),
        this.options.hostUserId,
      );
    });
  }

  private send(deliver: (requestId: string) => void): Promise<AiOutcome> {
    const requestId = (this.options.newId ?? (() => randomId()))();
    return new Promise<AiOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('The host did not answer. Try again in a moment.'));
      }, this.options.timeoutMs ?? AI_TIMEOUT_MS);
      this.pending.set(requestId, { resolve, reject, timer });
      deliver(requestId);
    });
  }

  override dispose(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('The session ended before the host answered.'));
    }
    this.pending.clear();
    super.dispose();
  }

  protected receive(message: ReceivedMessage): void {
    if (message.type !== 'ai-result' || message.from !== this.options.hostUserId) {
      return;
    }
    const payload = decodeFilePayload('ai-result', message.payload);
    const pending = payload === null ? undefined : this.pending.get(payload.requestId);
    if (payload === null || pending === undefined) {
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(payload.requestId);
    pending.resolve(
      payload.ok ? { ok: true, askId: payload.askId } : { ok: false, error: payload.error },
    );
  }
}
