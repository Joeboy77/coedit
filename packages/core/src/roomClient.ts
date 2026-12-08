import {
  canEdit,
  CLOSE_CODES,
  decodeControlBody,
  decodeEnvelope,
  encodeControlEnvelope,
  isEncryptedType,
  isServerControlType,
  isStoredType,
  isWriteType,
  MAX_PAYLOAD_BYTES,
  openEnvelope,
  PROTOCOL_VERSION,
  sealEnvelope,
  SERVER_ID,
  type ClientControlType,
  type ControlBody,
  type Credential,
  type EncryptedType,
  type Envelope,
  type Profile,
  type Role,
  type ServerControlType,
} from '@coedit/protocol';
import { Emitter } from './emitter.js';
import type { ConnectRelaySocket, RelaySocket } from './relaySocket.js';
import { timerScheduler, type Cancel, type Scheduler } from './scheduler.js';

export const WELCOME_TIMEOUT_MS = 15_000;
export const RECONNECT_INITIAL_DELAY_MS = 500;
export const RECONNECT_MAX_DELAY_MS = 30_000;
export const PING_INTERVAL_MS = 15_000;
export const ABNORMAL_CLOSURE = 1006;

const PERMANENT_TRANSPORT_CODES: ReadonlySet<number> = new Set([
  1002, 1003, 1007, 1008, 1009, 1010,
]);

export interface ReconnectOptions {
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly random?: () => number;
}

export type ConnectionState = 'open' | 'reconnecting';

export function reconnectDelay(attempt: number, options: ReconnectOptions = {}): number {
  const initial = options.initialDelayMs ?? RECONNECT_INITIAL_DELAY_MS;
  const max = options.maxDelayMs ?? RECONNECT_MAX_DELAY_MS;
  const ceiling = Math.min(max, initial * 2 ** Math.min(attempt, 30));
  const random = options.random ?? Math.random;
  return Math.round(ceiling / 2 + (ceiling / 2) * random());
}

export function shouldReconnect(code: number, reconnecting: boolean): boolean {
  if (code === CLOSE_CODES.helloTimeout || code === CLOSE_CODES.rateLimited) {
    return true;
  }
  if (code === CLOSE_CODES.duplicateUser) {
    return reconnecting;
  }
  return code < 4000 && !PERMANENT_TRANSPORT_CODES.has(code);
}

export interface RoomClientOptions {
  readonly url: string;
  readonly roomId: string;
  readonly userId: string;
  readonly key: Uint8Array;
  readonly clientVersion: string;
  readonly token: string;
  readonly credential: Credential;
  readonly connect: ConnectRelaySocket;
  readonly scheduler?: Scheduler;
  readonly welcomeTimeoutMs?: number;
  readonly maxPayloadBytes?: number;
  readonly alwaysCompress?: boolean;
  readonly reconnect?: ReconnectOptions | false;
  readonly refreshToken?: () => Promise<string>;
  readonly pingIntervalMs?: number;
  readonly now?: () => number;
}

export interface ReceivedMessage {
  readonly type: EncryptedType;
  readonly docId: string;
  readonly from: string;
  readonly directed: boolean;
  readonly payload: Uint8Array;
}

export interface JoinRequest {
  readonly userId: string;
  readonly profile: Profile;
}

export interface RoleChange {
  readonly userId: string;
  readonly role: Role;
}

export interface CloseInfo {
  readonly code: number;
  readonly reason: string;
}

export interface StoredPayload {
  readonly payload: Uint8Array;
  readonly from: string;
}

export class RoomClientError extends Error {
  constructor(
    message: string,
    readonly close: CloseInfo | null,
  ) {
    super(message);
    this.name = 'RoomClientError';
  }
}

type ClientState = 'connecting' | 'open' | 'reconnecting' | 'closed';

export class RoomClient {
  readonly onMessage = new Emitter<ReceivedMessage>();
  readonly onParticipantJoined = new Emitter<string>();
  readonly onParticipantLeft = new Emitter<string>();
  readonly onClose = new Emitter<CloseInfo>();
  readonly onPending = new Emitter<number>();
  readonly onJoinRequest = new Emitter<JoinRequest>();
  readonly onJoinCancelled = new Emitter<string>();
  readonly onRoleChanged = new Emitter<RoleChange>();
  readonly onConnectionChange = new Emitter<ConnectionState>();
  readonly onRtt = new Emitter<number>();
  readonly onStoredDoc = new Emitter<ControlBody<'store-doc'>>();

  private readonly members = new Map<string, Role>();
  private readonly profiles = new Map<string, Profile>();
  private ownRole: Role | null = null;
  private readonly lastSeqFrom = new Map<string, number>();
  private socket: RelaySocket | null = null;
  private state: ClientState = 'connecting';
  private seq = 0;
  private droppedCount = 0;
  private welcomed: (() => void) | null = null;
  private failed: ((error: RoomClientError) => void) | null = null;
  private cancelWelcome: Cancel | null = null;
  private cancelRetry: Cancel | null = null;
  private cancelPing: Cancel | null = null;
  private pingSentAt: number | null = null;
  private lastRtt: number | null = null;
  private attempt = 0;
  private failures = 0;
  private token: string;
  private readonly scheduler: Scheduler;

  private started = false;

  constructor(private readonly options: RoomClientOptions) {
    this.token = options.token;
    this.scheduler = options.scheduler ?? timerScheduler;
  }

  get userId(): string {
    return this.options.userId;
  }

  get roomId(): string {
    return this.options.roomId;
  }

  get participants(): ReadonlySet<string> {
    return new Set(this.members.keys());
  }

  get role(): Role | null {
    return this.ownRole;
  }

  profileOf(userId: string): Profile | null {
    return this.profiles.get(userId) ?? null;
  }

  roleOf(userId: string): Role | null {
    return userId === this.options.userId ? this.ownRole : (this.members.get(userId) ?? null);
  }

  get dropped(): number {
    return this.droppedCount;
  }

  get isOpen(): boolean {
    return this.state === 'open';
  }

  get isReconnecting(): boolean {
    return this.state === 'reconnecting';
  }

  get rttMs(): number | null {
    return this.lastRtt;
  }

  send(type: EncryptedType, docId: string, payload: Uint8Array, to?: string): void {
    if (this.state !== 'open' || this.socket === null) {
      return;
    }
    this.seq += 1;
    this.socket.send(
      sealEnvelope(
        this.options.key,
        {
          type,
          roomId: this.options.roomId,
          docId,
          from: this.options.userId,
          ...(to === undefined ? {} : { to }),
          seq: this.seq,
          payload,
        },
        { alwaysCompress: this.options.alwaysCompress ?? false },
      ),
    );
  }

  sealStored(docId: string, payload: Uint8Array): Uint8Array {
    this.seq += 1;
    return sealEnvelope(this.options.key, {
      type: 'doc-update',
      roomId: this.options.roomId,
      docId,
      from: this.options.userId,
      seq: this.seq,
      payload,
    });
  }

  openStored(bytes: Uint8Array, docId: string): StoredPayload | null {
    const decoded = decodeEnvelope(bytes);
    if (
      !decoded.ok ||
      !isStoredType(decoded.envelope.type) ||
      decoded.envelope.roomId !== this.options.roomId ||
      decoded.envelope.docId !== docId
    ) {
      return null;
    }
    const payload = openEnvelope(
      this.options.key,
      decoded.envelope,
      this.options.maxPayloadBytes ?? MAX_PAYLOAD_BYTES,
    );
    return payload === null ? null : { payload, from: decoded.envelope.from };
  }

  sendControl<T extends Exclude<ClientControlType, 'hello'>>(type: T, body: ControlBody<T>): void {
    if (this.state !== 'open' || this.socket === null) {
      return;
    }
    this.seq += 1;
    this.socket.send(
      encodeControlEnvelope({
        type,
        roomId: this.options.roomId,
        from: this.options.userId,
        seq: this.seq,
        body,
      }),
    );
  }

  close(): void {
    if (this.state === 'closed') {
      return;
    }
    this.abandonSocket();
    this.finish({ code: 1000, reason: 'client_closed' });
  }

  connect(): Promise<void> {
    if (this.started) {
      return Promise.reject(new RoomClientError('A RoomClient connects only once.', null));
    }
    this.started = true;
    return new Promise<void>((resolve, reject) => {
      this.welcomed = () => {
        this.welcomed = null;
        this.failed = null;
        resolve();
      };
      this.failed = (error) => {
        this.welcomed = null;
        this.failed = null;
        reject(error);
      };
      this.openSocket();
    });
  }

  private openSocket(): void {
    this.attempt += 1;
    const attempt = this.attempt;
    const current = (): boolean => attempt === this.attempt;
    this.armWelcomeTimeout(0);
    this.socket = this.options.connect(this.options.url, {
      onOpen: () => {
        if (current()) {
          this.sendHello();
        }
      },
      onMessage: (bytes) => {
        if (current()) {
          this.receive(bytes);
        }
      },
      onClose: (code, reason) => {
        if (current()) {
          this.socketClosed({ code, reason });
        }
      },
      onPong: () => {
        if (current()) {
          this.receivePong();
        }
      },
    });
  }

  private armWelcomeTimeout(extraMs: number): void {
    this.cancelWelcome?.();
    this.cancelWelcome = this.scheduler.schedule(
      () => {
        this.cancelWelcome = null;
        this.abandonSocket();
        this.socketClosed({ code: CLOSE_CODES.helloTimeout, reason: 'welcome_timeout' });
      },
      extraMs + (this.options.welcomeTimeoutMs ?? WELCOME_TIMEOUT_MS),
    );
  }

  private abandonSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.attempt += 1;
    this.cancelWelcome?.();
    this.cancelWelcome = null;
    this.stopPing();
    socket?.close();
  }

  private socketClosed(info: CloseInfo): void {
    if (this.state === 'closed') {
      return;
    }
    this.socket = null;
    this.cancelWelcome?.();
    this.cancelWelcome = null;
    this.stopPing();
    const canRetry =
      this.state !== 'connecting' &&
      this.options.reconnect !== false &&
      shouldReconnect(info.code, this.state === 'reconnecting');
    if (!canRetry) {
      this.finish(info);
      return;
    }
    this.enterReconnecting();
    this.scheduleReconnect();
  }

  private enterReconnecting(): void {
    if (this.state !== 'open') {
      return;
    }
    this.state = 'reconnecting';
    const left = [...this.members.keys()];
    this.members.clear();
    this.onConnectionChange.emit('reconnecting');
    for (const userId of left) {
      this.profiles.delete(userId);
      this.onParticipantLeft.emit(userId);
    }
  }

  private scheduleReconnect(): void {
    const options = this.options.reconnect === false ? {} : (this.options.reconnect ?? {});
    const delay = reconnectDelay(this.failures, options);
    this.failures += 1;
    this.cancelRetry = this.scheduler.schedule(() => {
      this.cancelRetry = null;
      void this.reconnectNow();
    }, delay);
  }

  private async reconnectNow(): Promise<void> {
    if (this.state !== 'reconnecting') {
      return;
    }
    if (this.options.refreshToken !== undefined) {
      try {
        this.token = await this.options.refreshToken();
      } catch {
        if (this.isReconnecting) {
          this.scheduleReconnect();
        }
        return;
      }
      if (!this.isReconnecting) {
        return;
      }
    }
    this.openSocket();
  }

  private startPing(): void {
    this.stopPing();
    const socket = this.socket;
    if (socket?.ping === undefined) {
      return;
    }
    const interval = this.options.pingIntervalMs ?? PING_INTERVAL_MS;
    const tick = (): void => {
      if (this.pingSentAt !== null) {
        this.abandonSocket();
        this.socketClosed({ code: ABNORMAL_CLOSURE, reason: 'ping_timeout' });
        return;
      }
      this.pingSentAt = this.now();
      socket.ping?.();
      this.cancelPing = this.scheduler.schedule(tick, interval);
    };
    this.cancelPing = this.scheduler.schedule(tick, interval);
  }

  private stopPing(): void {
    this.cancelPing?.();
    this.cancelPing = null;
    this.pingSentAt = null;
  }

  private receivePong(): void {
    if (this.pingSentAt === null) {
      return;
    }
    this.lastRtt = Math.max(0, this.now() - this.pingSentAt);
    this.pingSentAt = null;
    this.onRtt.emit(this.lastRtt);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private sendHello(): void {
    this.socket?.send(
      encodeControlEnvelope({
        type: 'hello',
        roomId: this.options.roomId,
        from: this.options.userId,
        seq: 0,
        body: {
          protocolVersion: PROTOCOL_VERSION,
          clientVersion: this.options.clientVersion,
          token: this.token,
          credential: this.options.credential,
        },
      }),
    );
  }

  private receive(bytes: Uint8Array): void {
    if (this.state === 'closed') {
      return;
    }
    const decoded = decodeEnvelope(bytes);
    if (!decoded.ok || decoded.envelope.roomId !== this.options.roomId) {
      this.drop();
      return;
    }
    const { envelope } = decoded;
    if (isServerControlType(envelope.type) && envelope.from === SERVER_ID) {
      this.receiveControl(envelope, envelope.type);
    } else if (isEncryptedType(envelope.type) && this.state === 'open') {
      this.receiveEncrypted(envelope, envelope.type);
    } else {
      this.drop();
    }
  }

  private receiveControl(envelope: Envelope, type: ServerControlType): void {
    if (envelope.to !== undefined && envelope.to !== this.options.userId) {
      this.drop();
      return;
    }
    switch (type) {
      case 'goodbye': {
        const body = decodeControlBody('goodbye', envelope.body);
        if (body === null || envelope.from !== SERVER_ID) {
          this.drop();
          return;
        }
        this.abandonSocket();
        this.socketClosed({ code: body.code, reason: body.reason });
        return;
      }
      case 'welcome': {
        const body = decodeControlBody('welcome', envelope.body);
        if (body === null || (this.state !== 'connecting' && this.state !== 'reconnecting')) {
          this.drop();
          return;
        }
        this.cancelWelcome?.();
        this.cancelWelcome = null;
        const reconnected = this.state === 'reconnecting';
        const previousRole = this.ownRole;
        this.lastSeqFrom.clear();
        for (const participant of body.participants) {
          this.profiles.set(participant.userId, participant.profile);
          if (participant.userId !== this.options.userId) {
            this.members.set(participant.userId, participant.role);
          }
        }
        this.ownRole = body.role;
        this.state = 'open';
        this.failures = 0;
        this.startPing();
        if (!reconnected) {
          this.welcomed?.();
          return;
        }
        this.onConnectionChange.emit('open');
        for (const userId of this.members.keys()) {
          this.onParticipantJoined.emit(userId);
        }
        if (previousRole !== body.role) {
          this.onRoleChanged.emit({ userId: this.options.userId, role: body.role });
        }
        return;
      }
      case 'participant-joined': {
        const body = decodeControlBody('participant-joined', envelope.body);
        if (body === null || body.userId === this.options.userId) {
          this.drop();
          return;
        }
        this.members.set(body.userId, body.role);
        this.profiles.set(body.userId, body.profile);
        this.lastSeqFrom.delete(body.userId);
        this.onParticipantJoined.emit(body.userId);
        return;
      }
      case 'join-pending': {
        const body = decodeControlBody('join-pending', envelope.body);
        if (body === null || (this.state !== 'connecting' && this.state !== 'reconnecting')) {
          this.drop();
          return;
        }
        this.armWelcomeTimeout(body.timeoutMs);
        this.onPending.emit(body.timeoutMs);
        return;
      }
      case 'join-request': {
        const body = decodeControlBody('join-request', envelope.body);
        if (body === null || this.ownRole !== 'host') {
          this.drop();
          return;
        }
        this.onJoinRequest.emit(body);
        return;
      }
      case 'join-cancelled': {
        const body = decodeControlBody('join-cancelled', envelope.body);
        if (body === null || this.ownRole !== 'host') {
          this.drop();
          return;
        }
        this.onJoinCancelled.emit(body.userId);
        return;
      }
      case 'store-doc': {
        const body = decodeControlBody('store-doc', envelope.body);
        if (body === null || this.state !== 'open') {
          this.drop();
          return;
        }
        this.onStoredDoc.emit(body);
        return;
      }
      case 'role-changed': {
        const body = decodeControlBody('role-changed', envelope.body);
        if (body === null || this.state !== 'open') {
          this.drop();
          return;
        }
        if (body.userId === this.options.userId) {
          this.ownRole = body.role;
        } else if (this.members.has(body.userId)) {
          this.members.set(body.userId, body.role);
        } else {
          this.drop();
          return;
        }
        this.onRoleChanged.emit(body);
        return;
      }
      case 'participant-left': {
        const body = decodeControlBody('participant-left', envelope.body);
        if (body === null || !this.members.delete(body.userId)) {
          this.drop();
          return;
        }
        this.profiles.delete(body.userId);
        this.lastSeqFrom.delete(body.userId);
        this.onParticipantLeft.emit(body.userId);
        return;
      }
    }
  }

  private receiveEncrypted(envelope: Envelope, type: EncryptedType): void {
    const { from, docId, to, seq } = envelope;
    const lastSeq = this.lastSeqFrom.get(from) ?? 0;
    const senderRole = this.members.get(from);
    if (
      senderRole === undefined ||
      (isWriteType(type) && !canEdit(senderRole)) ||
      docId === undefined ||
      (to !== undefined && to !== this.options.userId) ||
      seq <= lastSeq
    ) {
      this.drop();
      return;
    }
    const payload = openEnvelope(
      this.options.key,
      envelope,
      this.options.maxPayloadBytes ?? MAX_PAYLOAD_BYTES,
    );
    if (payload === null) {
      this.drop();
      return;
    }
    this.lastSeqFrom.set(from, seq);
    this.onMessage.emit({ type, docId, from, directed: to !== undefined, payload });
  }

  private drop(): void {
    this.droppedCount += 1;
  }

  private finish(info: CloseInfo): void {
    if (this.state === 'closed') {
      return;
    }
    const wasConnecting = this.state === 'connecting';
    this.state = 'closed';
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.cancelWelcome?.();
    this.cancelWelcome = null;
    this.stopPing();
    this.members.clear();
    this.profiles.clear();
    if (wasConnecting) {
      this.failed?.(new RoomClientError(`Connection closed before joining: ${info.reason}`, info));
    }
    this.onClose.emit(info);
  }
}
