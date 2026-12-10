import { randomId } from '@coedit/protocol';
import type * as Y from 'yjs';
import { Emitter, type Unsubscribe } from '../emitter.js';
import {
  decodeFilePayload,
  encodeFilePayload,
  MAX_RUN_CHUNK_LENGTH,
} from '../files/fileMessages.js';
import type { ReceivedMessage, RoomClient } from '../roomClient.js';
import { ROOM_MAPS } from '../roomDocument.js';
import {
  clip,
  MAX_BREAKPOINTS,
  MAX_DEBUG_VALUE,
  MAX_DEBUGGERS,
  mayDebug,
  readBreakpoints,
  readDebuggers,
  readDebugState,
  writeDebugRoom,
  type DebugError,
  type DebugOperation,
  type DebugOutcome,
  type DebugState,
  type SharedBreakpoint,
} from './debugRoom.js';

export const DEBUG_TIMEOUT_MS = 15_000;
export const DEBUG_BACKLOG_CHARS = 256 * 1024;

export type DebugClient = Pick<RoomClient, 'send' | 'onMessage' | 'roleOf' | 'onParticipantJoined'>;

export interface DebugOptions {
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly client: DebugClient;
  readonly userId: string;
  readonly hostUserId: string;
  readonly newId?: () => string;
  readonly timeoutMs?: number;
}

export interface DebugHandler {
  step(operation: Extract<DebugOperation, { kind: 'step' }>): Promise<DebugError | null>;
  addBreakpoint(fileId: string, line: number): Promise<DebugError | null>;
  removeBreakpoint(fileId: string, line: number): Promise<DebugError | null>;
}

export interface DebugService {
  readonly onDidChange: Emitter<undefined>;
  readonly onOutput: Emitter<string>;
  readonly userId: string;
  readonly hostUserId: string;
  state(): DebugState | null;
  breakpoints(): SharedBreakpoint[];
  debuggers(): Set<string>;
  canDebug(): boolean;
  backlog(): string;
  request(operation: DebugOperation): Promise<DebugOutcome>;
  dispose(): void;
}

interface Chunk {
  readonly seq: number;
  readonly text: string;
}

export function splitText(text: string, limit = MAX_RUN_CHUNK_LENGTH): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + limit, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) {
      end -= 1;
    }
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}

export function maskDebugState(state: DebugState, mask: (text: string) => string): DebugState {
  return {
    ...state,
    scopes: state.scopes.map((scope) => ({
      ...scope,
      variables: scope.variables.map((variable) => ({
        ...variable,
        value: clip(mask(variable.value), MAX_DEBUG_VALUE),
      })),
    })),
  };
}

function sameBreakpoint(left: SharedBreakpoint, fileId: string, line: number): boolean {
  return left.fileId === fileId && left.line === line;
}

abstract class RoomDebug implements DebugService {
  readonly onDidChange = new Emitter<undefined>();
  readonly onOutput = new Emitter<string>();
  protected readonly unsubscribes: Unsubscribe[] = [];
  protected chunks: Chunk[] = [];
  protected disposed = false;

  constructor(protected readonly options: DebugOptions) {
    const map = options.roomDoc.getMap<unknown>(ROOM_MAPS.debug);
    const observer = (_event: Y.YMapEvent<unknown>, transaction: Y.Transaction): void => {
      if (!this.disposed) {
        this.changed(transaction.local);
      }
    };
    map.observe(observer);
    this.unsubscribes.push(
      () => {
        map.unobserve(observer);
      },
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

  get hostUserId(): string {
    return this.options.hostUserId;
  }

  state(): DebugState | null {
    return readDebugState(this.options.roomDoc);
  }

  breakpoints(): SharedBreakpoint[] {
    return readBreakpoints(this.options.roomDoc);
  }

  debuggers(): Set<string> {
    return readDebuggers(this.options.roomDoc);
  }

  canDebug(): boolean {
    return mayDebug(this.debuggers(), this.options.userId, this.options.hostUserId);
  }

  backlog(): string {
    return this.chunks.map((chunk) => chunk.text).join('');
  }

  abstract request(operation: DebugOperation): Promise<DebugOutcome>;

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.onDidChange.clear();
    this.onOutput.clear();
  }

  protected changed(_local: boolean): void {
    this.onDidChange.emit(undefined);
  }

  protected keep(chunk: Chunk): void {
    this.chunks.push(chunk);
    let total = this.chunks.reduce((sum, item) => sum + item.text.length, 0);
    while (total > DEBUG_BACKLOG_CHARS && this.chunks.length > 1) {
      total -= this.chunks.shift()?.text.length ?? 0;
    }
    this.onOutput.emit(chunk.text);
  }

  protected abstract receive(message: ReceivedMessage): void;
}

export class HostDebugRoom extends RoomDebug {
  private current: DebugState | null = null;
  private shared: SharedBreakpoint[] = [];
  private allowed = new Set<string>();
  private handler: DebugHandler | null = null;
  private seq = 0;

  constructor(options: DebugOptions) {
    super(options);
    this.allowed = readDebuggers(options.roomDoc);
    this.write();
    this.unsubscribes.push(
      options.client.onParticipantJoined.on((userId) => {
        this.sendBacklog(userId);
      }),
    );
  }

  setHandler(handler: DebugHandler | null): void {
    this.handler = handler;
  }

  override state(): DebugState | null {
    return this.current;
  }

  override breakpoints(): SharedBreakpoint[] {
    return [...this.shared];
  }

  override debuggers(): Set<string> {
    return new Set(this.allowed);
  }

  publish(state: DebugState | null): void {
    if (this.disposed) {
      return;
    }
    if (state?.sessionId !== this.current?.sessionId) {
      this.chunks = [];
    }
    this.current = state;
    this.write();
  }

  setBreakpoints(breakpoints: readonly SharedBreakpoint[]): void {
    if (this.disposed) {
      return;
    }
    this.shared = breakpoints.slice(0, MAX_BREAKPOINTS);
    this.write();
  }

  grant(userId: string): void {
    if (this.allowed.has(userId) || userId === this.options.hostUserId) {
      return;
    }
    if (this.allowed.size >= MAX_DEBUGGERS) {
      throw new Error('Too many people can already control debugging.');
    }
    this.allowed.add(userId);
    this.write();
  }

  revoke(userId: string): void {
    if (this.allowed.delete(userId)) {
      this.write();
    }
  }

  output(text: string): void {
    const state = this.current;
    if (state === null || text.length === 0 || this.disposed) {
      return;
    }
    for (const piece of splitText(text)) {
      this.seq += 1;
      const chunk = { seq: this.seq, text: piece };
      this.keep(chunk);
      this.options.client.send(
        'debug-output',
        this.options.roomId,
        encodeFilePayload('debug-output', {
          sessionId: state.sessionId,
          seq: chunk.seq,
          chunk: piece,
        }),
      );
    }
  }

  request(operation: DebugOperation): Promise<DebugOutcome> {
    return this.perform(this.options.hostUserId, operation);
  }

  async perform(userId: string, operation: DebugOperation): Promise<DebugOutcome> {
    const error = await this.check(userId, operation);
    return error === null ? { ok: true } : { ok: false, error };
  }

  protected override changed(local: boolean): void {
    if (!local) {
      this.write();
      return;
    }
    super.changed(local);
  }

  protected receive(message: ReceivedMessage): void {
    if (message.type !== 'debug-op') {
      return;
    }
    const payload = decodeFilePayload('debug-op', message.payload);
    if (payload === null) {
      return;
    }
    void this.perform(message.from, payload.operation)
      .catch((): DebugOutcome => ({ ok: false, error: 'failed' }))
      .then((outcome) => {
        if (this.disposed) {
          return;
        }
        this.options.client.send(
          'debug-result',
          this.options.roomId,
          encodeFilePayload(
            'debug-result',
            outcome.ok
              ? { requestId: payload.requestId, ok: true }
              : { requestId: payload.requestId, ok: false, error: outcome.error },
          ),
          message.from,
        );
      });
  }

  private async check(userId: string, operation: DebugOperation): Promise<DebugError | null> {
    if (
      userId !== this.options.hostUserId &&
      (this.options.client.roleOf(userId) === null ||
        !mayDebug(this.allowed, userId, this.options.hostUserId))
    ) {
      return 'forbidden';
    }
    const handler = this.handler;
    if (handler === null) {
      return 'no_session';
    }
    switch (operation.kind) {
      case 'step': {
        const state = this.current;
        if (state?.sessionId !== operation.sessionId) {
          return 'no_session';
        }
        if ((operation.action === 'pause') === (state.status === 'stopped')) {
          return 'not_stopped';
        }
        return handler.step(operation);
      }
      case 'add-breakpoint':
        if (this.shared.some((item) => sameBreakpoint(item, operation.fileId, operation.line))) {
          return null;
        }
        if (this.shared.length >= MAX_BREAKPOINTS) {
          return 'too_many';
        }
        return handler.addBreakpoint(operation.fileId, operation.line);
      case 'remove-breakpoint':
        if (!this.shared.some((item) => sameBreakpoint(item, operation.fileId, operation.line))) {
          return null;
        }
        return handler.removeBreakpoint(operation.fileId, operation.line);
    }
  }

  private write(): void {
    if (this.disposed) {
      return;
    }
    writeDebugRoom(this.options.roomDoc, {
      state: this.current,
      breakpoints: this.shared,
      debuggers: [...this.allowed],
    });
  }

  private sendBacklog(userId: string): void {
    const state = this.current;
    if (state === null || this.disposed) {
      return;
    }
    for (const chunk of this.chunks) {
      this.options.client.send(
        'debug-output',
        this.options.roomId,
        encodeFilePayload('debug-output', {
          sessionId: state.sessionId,
          seq: chunk.seq,
          chunk: chunk.text,
        }),
        userId,
      );
    }
  }
}

interface Pending {
  readonly resolve: (outcome: DebugOutcome) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class GuestDebugRoom extends RoomDebug {
  private readonly pending = new Map<string, Pending>();
  private sessionId: string | null;
  private lastSeq = 0;

  constructor(options: DebugOptions) {
    super(options);
    this.sessionId = this.state()?.sessionId ?? null;
  }

  request(operation: DebugOperation): Promise<DebugOutcome> {
    const requestId = (this.options.newId ?? (() => randomId()))();
    return new Promise<DebugOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('The host did not answer. Try again in a moment.'));
      }, this.options.timeoutMs ?? DEBUG_TIMEOUT_MS);
      this.pending.set(requestId, { resolve, reject, timer });
      this.options.client.send(
        'debug-op',
        this.options.roomId,
        encodeFilePayload('debug-op', { requestId, operation }),
        this.options.hostUserId,
      );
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

  protected override changed(local: boolean): void {
    const sessionId = this.state()?.sessionId ?? null;
    if (sessionId !== null && sessionId !== this.sessionId) {
      this.restart(sessionId);
    }
    super.changed(local);
  }

  protected receive(message: ReceivedMessage): void {
    if (message.from !== this.options.hostUserId) {
      return;
    }
    if (message.type === 'debug-result') {
      const payload = decodeFilePayload('debug-result', message.payload);
      const pending = payload === null ? undefined : this.pending.get(payload.requestId);
      if (payload === null || pending === undefined) {
        return;
      }
      clearTimeout(pending.timer);
      this.pending.delete(payload.requestId);
      pending.resolve(payload.ok ? { ok: true } : { ok: false, error: payload.error });
      return;
    }
    if (message.type !== 'debug-output') {
      return;
    }
    const payload = decodeFilePayload('debug-output', message.payload);
    if (payload === null) {
      return;
    }
    if (payload.sessionId !== this.sessionId) {
      this.restart(payload.sessionId);
    }
    if (payload.seq <= this.lastSeq) {
      return;
    }
    this.lastSeq = payload.seq;
    this.keep({ seq: payload.seq, text: payload.chunk });
  }

  private restart(sessionId: string): void {
    this.sessionId = sessionId;
    this.chunks = [];
    this.lastSeq = 0;
  }
}
