import {
  decodeControlBody,
  decodeEnvelope,
  encodeControlEnvelope,
  isEncryptedType,
  isServerControlType,
  MAX_PAYLOAD_BYTES,
  openEnvelope,
  PROTOCOL_VERSION,
  sealEnvelope,
  SERVER_ID,
  type EncryptedType,
  type Envelope,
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

  private readonly members = new Set<string>();
  private readonly lastSeqFrom = new Map<string, number>();
  private socket: RelaySocket | null = null;
  private state: ClientState = 'connecting';
  private seq = 0;
  private droppedCount = 0;
  private welcomed: (() => void) | null = null;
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
    return this.members;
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
      const cancelTimeout = scheduler.schedule(() => {
        this.socket?.close();
        this.finish({ code: 4408, reason: 'welcome_timeout' });
      }, this.options.welcomeTimeoutMs ?? WELCOME_TIMEOUT_MS);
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
        body: { protocolVersion: PROTOCOL_VERSION, clientVersion: this.options.clientVersion },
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
        for (const userId of body.participants) {
          if (userId !== this.options.userId) {
            this.members.add(userId);
          }
        }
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
        this.members.add(body.userId);
        this.lastSeqFrom.delete(body.userId);
        this.onParticipantJoined.emit(body.userId);
        return;
      }
      case 'participant-left': {
        const body = decodeControlBody('participant-left', envelope.body);
        if (body === null || !this.members.delete(body.userId)) {
          this.drop();
          return;
        }
        this.lastSeqFrom.delete(body.userId);
        this.onParticipantLeft.emit(body.userId);
        return;
      }
    }
  }

  private receiveEncrypted(envelope: Envelope, type: EncryptedType): void {
    const { from, docId, to, seq } = envelope;
    const lastSeq = this.lastSeqFrom.get(from) ?? 0;
    if (
      !this.members.has(from) ||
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
    if (wasConnecting) {
      this.failed?.(new RoomClientError(`Connection closed before joining: ${info.reason}`, info));
    }
    this.onClose.emit(info);
  }
}
