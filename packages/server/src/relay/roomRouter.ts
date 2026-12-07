import {
  decodeControlBody,
  decodeEnvelope,
  encodeControlEnvelope,
  isEncryptedType,
  NONCE_BYTES,
  PROTOCOL_VERSION,
  SERVER_ID,
  type ControlBody,
  type Envelope,
  type ServerControlType,
} from '@coedit/protocol';
import type { Logger } from '../logger.js';

export interface Peer {
  send(bytes: Uint8Array): void;
  close(code: number, reason: string): void;
}

export const CLOSE_CODES = {
  invalidHello: 4400,
  roomFull: 4403,
  helloTimeout: 4408,
  duplicateUser: 4409,
  unsupportedProtocol: 4426,
} as const;

export interface RouterLimits {
  readonly maxParticipants: number;
}

export interface RouterStats {
  readonly dropped: number;
  readonly forwarded: number;
}

export interface Connection {
  readonly joined: boolean;
  receive(bytes: Uint8Array): void;
  disconnect(): void;
}

interface Member {
  readonly userId: string;
  readonly peer: Peer;
}

type ConnectionState =
  | { readonly kind: 'awaiting-hello' }
  | { readonly kind: 'joined'; readonly roomId: string; readonly member: Member }
  | { readonly kind: 'closed' };

export class RoomRouter {
  private readonly rooms = new Map<string, Map<string, Member>>();
  private droppedCount = 0;
  private forwardedCount = 0;

  constructor(
    private readonly limits: RouterLimits,
    private readonly logger: Logger,
  ) {}

  get stats(): RouterStats {
    return { dropped: this.droppedCount, forwarded: this.forwardedCount };
  }

  participantsOf(roomId: string): string[] {
    return [...(this.rooms.get(roomId)?.keys() ?? [])];
  }

  connect(peer: Peer): Connection {
    let state: ConnectionState = { kind: 'awaiting-hello' };
    return {
      get joined() {
        return state.kind === 'joined';
      },
      receive: (bytes) => {
        if (state.kind === 'awaiting-hello') {
          state = this.handleHello(peer, bytes);
        } else if (state.kind === 'joined') {
          this.route(state.roomId, state.member, bytes);
        }
      },
      disconnect: () => {
        if (state.kind === 'joined') {
          this.leave(state.roomId, state.member);
        }
        state = { kind: 'closed' };
      },
    };
  }

  private handleHello(peer: Peer, bytes: Uint8Array): ConnectionState {
    const decoded = decodeEnvelope(bytes);
    if (!decoded.ok || decoded.envelope.type !== 'hello' || decoded.envelope.nonce.length !== 0) {
      peer.close(CLOSE_CODES.invalidHello, 'invalid_hello');
      return { kind: 'closed' };
    }
    const { roomId, from: userId } = decoded.envelope;
    const hello = decodeControlBody('hello', decoded.envelope.body);
    if (hello === null || userId === SERVER_ID) {
      peer.close(CLOSE_CODES.invalidHello, 'invalid_hello');
      return { kind: 'closed' };
    }
    if (hello.protocolVersion !== PROTOCOL_VERSION) {
      peer.close(CLOSE_CODES.unsupportedProtocol, 'unsupported_protocol');
      return { kind: 'closed' };
    }
    const room = this.rooms.get(roomId) ?? new Map<string, Member>();
    if (room.has(userId)) {
      peer.close(CLOSE_CODES.duplicateUser, 'duplicate_user');
      return { kind: 'closed' };
    }
    if (room.size >= this.limits.maxParticipants) {
      peer.close(CLOSE_CODES.roomFull, 'room_full');
      return { kind: 'closed' };
    }
    const member: Member = { userId, peer };
    room.set(userId, member);
    this.rooms.set(roomId, room);
    this.sendControl(member, roomId, 'welcome', { participants: [...room.keys()] });
    for (const other of room.values()) {
      if (other !== member) {
        this.sendControl(other, roomId, 'participant-joined', { userId });
      }
    }
    this.logger.info('participant_joined', { roomId, participants: room.size });
    return { kind: 'joined', roomId, member };
  }

  private route(roomId: string, sender: Member, bytes: Uint8Array): void {
    const decoded = decodeEnvelope(bytes);
    if (!decoded.ok || !this.isRoutable(decoded.envelope, roomId, sender)) {
      this.droppedCount += 1;
      return;
    }
    const room = this.rooms.get(roomId);
    const { to } = decoded.envelope;
    if (room === undefined) {
      this.droppedCount += 1;
      return;
    }
    if (to !== undefined) {
      const recipient = room.get(to);
      if (recipient === undefined || recipient === sender) {
        this.droppedCount += 1;
        return;
      }
      recipient.peer.send(bytes);
      this.forwardedCount += 1;
      return;
    }
    for (const member of room.values()) {
      if (member !== sender) {
        member.peer.send(bytes);
        this.forwardedCount += 1;
      }
    }
  }

  private isRoutable(envelope: Envelope, roomId: string, sender: Member): boolean {
    return (
      isEncryptedType(envelope.type) &&
      envelope.roomId === roomId &&
      envelope.from === sender.userId &&
      envelope.docId !== undefined &&
      envelope.nonce.length === NONCE_BYTES
    );
  }

  private leave(roomId: string, member: Member): void {
    const room = this.rooms.get(roomId);
    if (room?.get(member.userId) !== member) {
      return;
    }
    room.delete(member.userId);
    if (room.size === 0) {
      this.rooms.delete(roomId);
    }
    for (const other of room.values()) {
      this.sendControl(other, roomId, 'participant-left', { userId: member.userId });
    }
    this.logger.info('participant_left', { roomId, participants: room.size });
  }

  private sendControl<T extends ServerControlType>(
    member: Member,
    roomId: string,
    type: T,
    body: ControlBody<T>,
  ): void {
    member.peer.send(
      encodeControlEnvelope({ type, roomId, from: SERVER_ID, to: member.userId, seq: 0, body }),
    );
  }
}
