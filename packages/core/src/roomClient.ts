import {
  canEdit,
  CLOSE_CODES,
  decodeControlBody,
  decodeEnvelope,
  encodeControlEnvelope,
  isEncryptedType,
  isServerControlType,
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
import { timerScheduler, type Scheduler } from './scheduler.js';

export const WELCOME_TIMEOUT_MS = 15_000;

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

export class RoomClientError extends Error {
  constructor(
    message: string,
    readonly close: CloseInfo | null,
  ) {
    super(message);
    this.name = 'RoomClientError';
  }
}

type ClientState = 'connecting' | 'open' | 'closed';

export class RoomClient {
  readonly onMessage = new Emitter<ReceivedMessage>();
  readonly onParticipantJoined = new Emitter<string>();
  readonly onParticipantLeft = new Emitter<string>();
  readonly onClose = new Emitter<CloseInfo>();
  readonly onPending = new Emitter<number>();
  readonly onJoinRequest = new Emitter<JoinRequest>();
  readonly onJoinCancelled = new Emitter<string>();
  readonly onRoleChanged = new Emitter<RoleChange>();

  private readonly members = new Map<string, Role>();
  private readonly profiles = new Map<string, Profile>();
  private ownRole: Role | null = null;
  private readonly lastSeqFrom = new Map<string, number>();
  private socket: RelaySocket | null = null;
  private state: ClientState = 'connecting';
  private seq = 0;
  private droppedCount = 0;
  private welcomed: (() => void) | null = null;
  private extendWelcome: ((delayMs: number) => void) | null = null;
  private failed: ((error: RoomClientError) => void) | null = null;

  private started = false;

  constructor(private readonly options: RoomClientOptions) {}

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
    this.socket?.close();
    this.finish({ code: 1000, reason: 'client_closed' });
  }

  connect(): Promise<void> {
    if (this.started) {
      return Promise.reject(new RoomClientError('A RoomClient connects only once.', null));
    }
    this.started = true;
    const scheduler = this.options.scheduler ?? timerScheduler;
    return new Promise<void>((resolve, reject) => {
      const welcomeTimeoutMs = this.options.welcomeTimeoutMs ?? WELCOME_TIMEOUT_MS;
      const timeOut = (): void => {
        this.socket?.close();
        this.finish({ code: CLOSE_CODES.helloTimeout, reason: 'welcome_timeout' });
      };
      let cancelTimeout = scheduler.schedule(timeOut, welcomeTimeoutMs);
      this.extendWelcome = (delayMs) => {
        cancelTimeout();
        cancelTimeout = scheduler.schedule(timeOut, delayMs + welcomeTimeoutMs);
      };
      this.welcomed = () => {
        cancelTimeout();
        resolve();
      };
      this.failed = (error) => {
        cancelTimeout();
        reject(error);
      };
      this.socket = this.options.connect(this.options.url, {
        onOpen: () => {
          this.sendHello();
        },
        onMessage: (bytes) => {
          this.receive(bytes);
        },
        onClose: (code, reason) => {
          this.finish({ code, reason });
        },
      });
    });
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
          token: this.options.token,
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
      case 'welcome': {
        const body = decodeControlBody('welcome', envelope.body);
        if (body === null || this.state !== 'connecting') {
          this.drop();
          return;
        }
        for (const participant of body.participants) {
          this.profiles.set(participant.userId, participant.profile);
          if (participant.userId !== this.options.userId) {
            this.members.set(participant.userId, participant.role);
          }
        }
        this.ownRole = body.role;
        this.state = 'open';
        this.welcomed?.();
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
        if (body === null || this.state !== 'connecting') {
          this.drop();
          return;
        }
        this.extendWelcome?.(body.timeoutMs);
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
    this.members.clear();
    this.profiles.clear();
    if (wasConnecting) {
      this.failed?.(new RoomClientError(`Connection closed before joining: ${info.reason}`, info));
    }
    this.onClose.emit(info);
  }
}
