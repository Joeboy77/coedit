import {
  canEdit,
  CLOSE_CODES,
  decodeControlBody,
  decodeEnvelope,
  encodeControlEnvelope,
  fromBase64Url,
  isClientControlType,
  isEncryptedType,
  isMemberControlType,
  isStoredType,
  isDirectedType,
  isWriteType,
  MAX_STORE_UPDATES_PER_MESSAGE,
  NONCE_BYTES,
  PROTOCOL_VERSION,
  restrictionAllows,
  SERVER_ID,
  type ClientControlType,
  type CloseReason,
  type ControlBody,
  type Envelope,
  type Profile,
  type Role,
  type ServerControlType,
  toBase64Url,
} from '@coedit/protocol';
import type { AuditEvent, AuditSink } from '../audit.js';
import type { Identity } from '../auth/authService.js';
import type { VerifiedClaims } from '../policy.js';
import type { Logger } from '../logger.js';
import type { RateLimiter } from '../rateLimiter.js';
import type { RoomDirectory } from '../rooms/roomDirectory.js';
import type { KeepAlive } from '../storage/keepAlive.js';
import type { StoredDoc } from '../storage/keepAliveStore.js';

export { CLOSE_CODES };

export const APPROVAL_TIMEOUT_MS = 120_000;
export const HOST_GRACE_MS = 300_000;
export const MAX_PENDING_PER_ROOM = 20;
export const STORE_CHUNK_SHARE = 0.6;

export interface Peer {
  send(bytes: Uint8Array): void;
  close(code: number, reason: string): void;
}

export interface PeerInfo {
  readonly address: string;
}

export interface RouterLimits {
  readonly maxParticipants: number;
  readonly approvalTimeoutMs?: number;
  readonly hostGraceMs?: number;
  readonly maxMessageBytes?: number;
}

export interface RouterDependencies {
  readonly audit?: AuditSink;
  readonly identify: (token: string) => Identity | null;
  readonly directory: RoomDirectory;
  readonly joinLimiter: RateLimiter;
  readonly keepAlive?: KeepAlive;
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
  readonly blockedTypes?: ReadonlySet<string>;
}

export interface RouterStats {
  readonly dropped: number;
  readonly forwarded: number;
}

export interface Connection {
  readonly joined: boolean;
  readonly greeted: boolean;
  receive(bytes: Uint8Array): void;
  disconnect(): void;
}

interface Member {
  readonly userId: string;
  readonly peer: Peer;
  readonly profile: Profile;
  role: Role;
}

interface PendingGuest {
  readonly userId: string;
  readonly peer: Peer;
  readonly profile: Profile;
  readonly claims: VerifiedClaims;
  readonly cancelTimeout: () => void;
  readonly admitted: (member: Member) => void;
}

interface LiveRoom {
  readonly members: Map<string, Member>;
  readonly pending: Map<string, PendingGuest>;
  cancelGrace: (() => void) | null;
}

type ConnectionState =
  | { readonly kind: 'awaiting-hello' }
  | { readonly kind: 'pending'; readonly roomId: string; readonly guest: PendingGuest }
  | { readonly kind: 'joined'; readonly roomId: string; readonly member: Member }
  | { readonly kind: 'closed' };

const defaultSchedule = (callback: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(callback, delayMs);
  return () => {
    clearTimeout(timer);
  };
};

function closeWith(peer: Peer, reason: CloseReason): ConnectionState {
  peer.close(CLOSE_CODES[reason], reason);
  return { kind: 'closed' };
}

export class RoomRouter {
  private readonly rooms = new Map<string, LiveRoom>();
  private readonly schedule: (callback: () => void, delayMs: number) => () => void;
  private droppedCount = 0;
  private forwardedCount = 0;

  constructor(
    private readonly limits: RouterLimits,
    private readonly logger: Logger,
    private readonly dependencies: RouterDependencies,
  ) {
    this.schedule = dependencies.schedule ?? defaultSchedule;
  }

  get stats(): RouterStats {
    return { dropped: this.droppedCount, forwarded: this.forwardedCount };
  }

  participantsOf(roomId: string): string[] {
    return [...(this.rooms.get(roomId)?.members.keys() ?? [])];
  }

  pendingOf(roomId: string): string[] {
    return [...(this.rooms.get(roomId)?.pending.keys() ?? [])];
  }

  endRoom(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (room === undefined) {
      return;
    }
    for (const guest of [...room.pending.values()]) {
      closeWith(guest.peer, 'roomEnded');
    }
    for (const member of [...room.members.values()]) {
      closeWith(member.peer, 'roomEnded');
    }
  }

  keepAliveChanged(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (room === undefined) {
      return;
    }
    if (this.dependencies.directory.isKeepAlive(roomId)) {
      room.cancelGrace?.();
      room.cancelGrace = null;
    } else {
      this.watchHostAbsence(roomId, room);
    }
  }

  connect(peer: Peer, info: PeerInfo = { address: 'unknown' }): Connection {
    let state: ConnectionState = { kind: 'awaiting-hello' };
    const admitted = (member: Member, roomId: string): void => {
      state = { kind: 'joined', roomId, member };
    };
    return {
      get joined() {
        return state.kind === 'joined';
      },
      get greeted() {
        return state.kind !== 'awaiting-hello';
      },
      receive: (bytes) => {
        if (state.kind === 'awaiting-hello') {
          state = this.handleHello(peer, info, bytes, admitted);
        } else if (state.kind === 'joined') {
          this.receiveFromMember(state.roomId, state.member, bytes);
        } else if (state.kind === 'pending') {
          this.droppedCount += 1;
        }
      },
      disconnect: () => {
        if (state.kind === 'joined') {
          this.leave(state.roomId, state.member);
        } else if (state.kind === 'pending') {
          this.cancelPending(state.roomId, state.guest);
        }
        state = { kind: 'closed' };
      },
    };
  }

  private handleHello(
    peer: Peer,
    info: PeerInfo,
    bytes: Uint8Array,
    admitted: (member: Member, roomId: string) => void,
  ): ConnectionState {
    const decoded = decodeEnvelope(bytes);
    if (!decoded.ok || decoded.envelope.type !== 'hello' || decoded.envelope.nonce.length !== 0) {
      return closeWith(peer, 'invalidHello');
    }
    const { roomId, from: userId } = decoded.envelope;
    const hello = decodeControlBody('hello', decoded.envelope.body);
    if (hello === null || userId === SERVER_ID) {
      return closeWith(peer, 'invalidHello');
    }
    if (hello.protocolVersion !== PROTOCOL_VERSION) {
      return closeWith(peer, 'unsupportedProtocol');
    }
    const identity = this.dependencies.identify(hello.token);
    if (identity?.userId !== userId) {
      return closeWith(peer, 'unauthorized');
    }
    const { directory } = this.dependencies;
    if (!directory.has(roomId)) {
      return closeWith(peer, 'roomNotFound');
    }
    const room = this.rooms.get(roomId) ?? {
      members: new Map(),
      pending: new Map(),
      cancelGrace: null,
    };
    this.replaceEarlierConnection(roomId, room, userId);
    if (room.members.size + room.pending.size >= this.limits.maxParticipants) {
      return closeWith(peer, 'roomFull');
    }
    const { credential } = hello;
    if (credential.kind === 'host') {
      if (!directory.isHostToken(roomId, userId, credential.hostToken)) {
        return closeWith(peer, 'unauthorized');
      }
      this.rooms.set(roomId, room);
      const member = this.admit(roomId, room, userId, 'host', peer, identity.profile);
      return { kind: 'joined', roomId, member };
    }
    if (directory.isBanned(roomId, userId)) {
      return closeWith(peer, 'removed');
    }
    const knownRole = directory.roleOf(roomId, userId);
    if (knownRole !== null && knownRole !== 'host') {
      this.rooms.set(roomId, room);
      const member = this.admit(roomId, room, userId, knownRole, peer, identity.profile);
      this.watchHostAbsence(roomId, room);
      return { kind: 'joined', roomId, member };
    }
    if (!directory.isValidInvite(roomId, credential.inviteToken)) {
      return closeWith(peer, 'unauthorized');
    }
    const restriction = directory.restrictionOf(roomId);
    if (
      restriction !== null &&
      !restrictionAllows(restriction, {
        githubLogin: identity.claims.github,
        emailDomains: identity.claims.emailDomains,
      })
    ) {
      this.audit({
        event: 'join_refused',
        roomId,
        userId,
        claims: identity.claims,
        reason: 'room_restriction',
      });
      return closeWith(peer, 'notAllowed');
    }
    if (!this.dependencies.joinLimiter.takeAll([`user:${userId}`, `ip:${info.address}`])) {
      return closeWith(peer, 'rateLimited');
    }
    const host = this.hostMember(roomId, room);
    if (host === undefined) {
      return closeWith(peer, 'hostOffline');
    }
    if (room.pending.size >= MAX_PENDING_PER_ROOM) {
      return closeWith(peer, 'roomFull');
    }
    this.rooms.set(roomId, room);
    const timeoutMs = this.limits.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS;
    const guest: PendingGuest = {
      userId,
      peer,
      profile: identity.profile,
      claims: identity.claims,
      cancelTimeout: this.schedule(() => {
        if (room.pending.get(userId) === guest) {
          closeWith(peer, 'approvalTimeout');
        }
      }, timeoutMs),
      admitted: (member) => {
        admitted(member, roomId);
      },
    };
    room.pending.set(userId, guest);
    this.sendControl(peer, userId, roomId, 'join-pending', { timeoutMs });
    this.sendControl(host.peer, host.userId, roomId, 'join-request', {
      userId,
      profile: identity.profile,
    });
    this.logger.info('join_requested', { roomId, pending: room.pending.size });
    this.audit({ event: 'join_requested', roomId, userId, claims: identity.claims });
    return { kind: 'pending', roomId, guest };
  }

  private audit(event: AuditEvent): void {
    this.dependencies.audit?.record(event);
  }

  private admit(
    roomId: string,
    room: LiveRoom,
    userId: string,
    role: Role,
    peer: Peer,
    profile: Profile,
  ): Member {
    const member: Member = { userId, peer, role, profile };
    room.members.set(userId, member);
    this.dependencies.directory.connected(roomId);
    this.dependencies.keepAlive?.touch(roomId);
    if (role === 'host') {
      room.cancelGrace?.();
      room.cancelGrace = null;
      this.dependencies.directory.hostConnected(roomId);
    }
    this.sendControl(peer, userId, roomId, 'welcome', {
      role,
      participants: [...room.members.values()].map((other) => ({
        userId: other.userId,
        role: other.role,
        profile: other.profile,
      })),
    });
    for (const other of room.members.values()) {
      if (other !== member) {
        this.sendControl(other.peer, other.userId, roomId, 'participant-joined', {
          userId,
          role,
          profile,
        });
      }
    }
    this.logger.info('participant_joined', { roomId, participants: room.members.size, role });
    return member;
  }

  private watchHostAbsence(roomId: string, room: LiveRoom): void {
    if (
      room.cancelGrace !== null ||
      this.hostMember(roomId, room) !== undefined ||
      this.dependencies.directory.isKeepAlive(roomId)
    ) {
      return;
    }
    const awayFor = this.dependencies.directory.hostAwayFor(roomId);
    if (awayFor === null) {
      return;
    }
    const graceMs = this.limits.hostGraceMs ?? HOST_GRACE_MS;
    room.cancelGrace = this.schedule(
      () => {
        room.cancelGrace = null;
        this.expireHost(roomId, room);
      },
      Math.max(0, graceMs - awayFor),
    );
  }

  private expireHost(roomId: string, room: LiveRoom): void {
    if (
      this.hostMember(roomId, room) !== undefined ||
      this.dependencies.directory.isKeepAlive(roomId)
    ) {
      return;
    }
    for (const guest of [...room.pending.values()]) {
      closeWith(guest.peer, 'hostOffline');
    }
    for (const member of [...room.members.values()]) {
      closeWith(member.peer, 'hostOffline');
    }
    this.dependencies.directory.delete(roomId);
    this.logger.info('host_grace_expired', { roomId });
  }

  private hostMember(roomId: string, room: LiveRoom): Member | undefined {
    const hostUserId = this.dependencies.directory.hostOf(roomId);
    return hostUserId === null ? undefined : room.members.get(hostUserId);
  }

  private receiveFromMember(roomId: string, sender: Member, bytes: Uint8Array): void {
    const decoded = decodeEnvelope(bytes);
    if (
      !decoded.ok ||
      decoded.envelope.roomId !== roomId ||
      decoded.envelope.from !== sender.userId
    ) {
      this.droppedCount += 1;
      return;
    }
    const { envelope } = decoded;
    if (isMemberControlType(envelope.type)) {
      this.receiveStoreControl(roomId, sender, envelope);
      return;
    }
    if (isClientControlType(envelope.type)) {
      this.receiveControl(roomId, sender, envelope, envelope.type);
      return;
    }
    this.route(roomId, sender, envelope, bytes);
  }

  private receiveControl(
    roomId: string,
    sender: Member,
    envelope: Envelope,
    type: ClientControlType,
  ): void {
    const room = this.rooms.get(roomId);
    if (room === undefined || sender.role !== 'host' || envelope.nonce.length !== 0) {
      this.droppedCount += 1;
      return;
    }
    switch (type) {
      case 'join-decision': {
        const body = decodeControlBody('join-decision', envelope.body);
        const guest = body === null ? undefined : room.pending.get(body.userId);
        if (body === null || guest === undefined) {
          this.droppedCount += 1;
          return;
        }
        room.pending.delete(guest.userId);
        guest.cancelTimeout();
        if (!body.accept) {
          closeWith(guest.peer, 'declined');
          this.logger.info('join_declined', { roomId });
          this.audit({
            event: 'join_declined',
            roomId,
            userId: guest.userId,
            claims: guest.claims,
          });
          return;
        }
        this.audit({
          event: 'join_approved',
          roomId,
          userId: guest.userId,
          claims: guest.claims,
          reason: body.role,
        });
        this.dependencies.directory.admit(roomId, guest.userId, body.role);
        guest.admitted(
          this.admit(roomId, room, guest.userId, body.role, guest.peer, guest.profile),
        );
        return;
      }
      case 'role-set': {
        const body = decodeControlBody('role-set', envelope.body);
        const member = body === null ? undefined : room.members.get(body.userId);
        if (
          body === null ||
          member === undefined ||
          member.role === 'host' ||
          !this.dependencies.directory.setRole(roomId, body.userId, body.role)
        ) {
          this.droppedCount += 1;
          return;
        }
        member.role = body.role;
        for (const other of room.members.values()) {
          this.sendControl(other.peer, other.userId, roomId, 'role-changed', {
            userId: body.userId,
            role: body.role,
          });
        }
        return;
      }
      case 'remove': {
        const body = decodeControlBody('remove', envelope.body);
        if (body === null || body.userId === sender.userId) {
          this.droppedCount += 1;
          return;
        }
        this.dependencies.directory.ban(roomId, body.userId);
        const target = room.members.get(body.userId) ?? room.pending.get(body.userId);
        if (target !== undefined) {
          closeWith(target.peer, 'removed');
        }
        this.logger.info('participant_removed', { roomId });
        this.audit({ event: 'participant_removed', roomId, userId: body.userId });
        return;
      }
      case 'hello':
      case 'store-read':
      case 'store-snapshot':
        this.droppedCount += 1;
        return;
    }
  }

  private receiveStoreControl(roomId: string, sender: Member, envelope: Envelope): void {
    const { keepAlive } = this.dependencies;
    if (envelope.nonce.length !== 0) {
      this.droppedCount += 1;
      return;
    }
    if (envelope.type === 'store-read') {
      const body = decodeControlBody('store-read', envelope.body);
      if (body === null) {
        this.droppedCount += 1;
        return;
      }
      const reading =
        keepAlive === undefined ? Promise.resolve(null) : keepAlive.read(roomId, body.docId);
      void reading
        .catch(() => null)
        .then((stored) => {
          this.sendStoredDoc(sender, roomId, body.docId, stored);
        });
      return;
    }
    const body = decodeControlBody('store-snapshot', envelope.body);
    const bytes = body === null ? null : fromBase64Url(body.envelope);
    if (body === null || bytes === null || keepAlive === undefined || !canEdit(sender.role)) {
      this.droppedCount += 1;
      return;
    }
    void keepAlive
      .snapshot(roomId, body.docId, sender.userId, body.coversSeq, bytes)
      .catch(() => 'invalid' as const)
      .then((result) => {
        if (result !== 'stored') {
          this.droppedCount += 1;
        }
      });
  }

  private sendStoredDoc(
    member: Member,
    roomId: string,
    docId: string,
    stored: StoredDoc | null,
  ): void {
    const budget = Math.floor(
      (this.limits.maxMessageBytes ?? Number.MAX_SAFE_INTEGER) * STORE_CHUNK_SHARE,
    );
    const storedSnapshot = stored?.snapshot ?? null;
    const snapshot = storedSnapshot === null ? null : toBase64Url(storedSnapshot);
    const base = {
      docId,
      available: stored !== null,
      snapshotSeq: stored?.snapshotSeq ?? 0,
    };
    let chunk: { seq: number; envelope: string }[] = [];
    let used = snapshot?.length ?? 0;
    let first = true;
    const flush = (done: boolean): void => {
      this.sendControl(member.peer, member.userId, roomId, 'store-doc', {
        ...base,
        snapshot: first ? snapshot : null,
        updates: chunk,
        done,
      });
      first = false;
      chunk = [];
      used = 0;
    };
    for (const update of stored?.updates ?? []) {
      const envelope = toBase64Url(update.ciphertext);
      if (
        chunk.length > 0 &&
        (used + envelope.length > budget || chunk.length >= MAX_STORE_UPDATES_PER_MESSAGE)
      ) {
        flush(false);
      }
      chunk.push({ seq: update.seq, envelope });
      used += envelope.length;
    }
    flush(true);
  }

  private route(roomId: string, sender: Member, envelope: Envelope, bytes: Uint8Array): void {
    const room = this.rooms.get(roomId);
    if (
      room === undefined ||
      !isEncryptedType(envelope.type) ||
      envelope.docId === undefined ||
      envelope.nonce.length !== NONCE_BYTES ||
      this.dependencies.blockedTypes?.has(envelope.type) === true ||
      (isDirectedType(envelope.type) && envelope.to === undefined) ||
      (isWriteType(envelope.type) && !canEdit(sender.role))
    ) {
      this.droppedCount += 1;
      return;
    }
    if (isStoredType(envelope.type)) {
      this.dependencies.keepAlive?.record(roomId, envelope.docId, sender.userId, bytes);
    }
    const { to } = envelope;
    if (to !== undefined) {
      const recipient = room.members.get(to);
      if (recipient === undefined || recipient === sender) {
        this.droppedCount += 1;
        return;
      }
      recipient.peer.send(bytes);
      this.forwardedCount += 1;
      return;
    }
    for (const member of room.members.values()) {
      if (member !== sender) {
        member.peer.send(bytes);
        this.forwardedCount += 1;
      }
    }
  }

  private replaceEarlierConnection(roomId: string, room: LiveRoom, userId: string): void {
    const member = room.members.get(userId);
    if (member !== undefined) {
      room.members.delete(userId);
      this.dependencies.directory.disconnected(roomId);
      closeWith(member.peer, 'duplicateUser');
      this.logger.info('participant_replaced', { roomId });
    }
    const pending = room.pending.get(userId);
    if (pending !== undefined) {
      this.cancelPending(roomId, pending);
      closeWith(pending.peer, 'duplicateUser');
    }
  }

  private cancelPending(roomId: string, guest: PendingGuest): void {
    const room = this.rooms.get(roomId);
    if (room?.pending.get(guest.userId) !== guest) {
      return;
    }
    room.pending.delete(guest.userId);
    guest.cancelTimeout();
    const host = this.hostMember(roomId, room);
    if (host !== undefined) {
      this.sendControl(host.peer, host.userId, roomId, 'join-cancelled', { userId: guest.userId });
    }
    this.forgetIfEmpty(roomId, room);
  }

  private leave(roomId: string, member: Member): void {
    const room = this.rooms.get(roomId);
    if (room?.members.get(member.userId) !== member) {
      return;
    }
    room.members.delete(member.userId);
    this.dependencies.directory.disconnected(roomId);
    this.dependencies.keepAlive?.touch(roomId);
    for (const other of room.members.values()) {
      this.sendControl(other.peer, other.userId, roomId, 'participant-left', {
        userId: member.userId,
      });
    }
    if (member.role === 'host') {
      this.dependencies.directory.hostDisconnected(roomId);
      for (const guest of [...room.pending.values()]) {
        closeWith(guest.peer, 'hostOffline');
      }
      this.watchHostAbsence(roomId, room);
    }
    this.forgetIfEmpty(roomId, room);
    this.logger.info('participant_left', { roomId, participants: room.members.size });
  }

  private forgetIfEmpty(roomId: string, room: LiveRoom): void {
    if (room.members.size === 0 && room.pending.size === 0 && this.rooms.get(roomId) === room) {
      room.cancelGrace?.();
      room.cancelGrace = null;
      this.rooms.delete(roomId);
    }
  }

  private sendControl<T extends ServerControlType>(
    peer: Peer,
    userId: string,
    roomId: string,
    type: T,
    body: ControlBody<T>,
  ): void {
    peer.send(encodeControlEnvelope({ type, roomId, from: SERVER_ID, to: userId, seq: 0, body }));
  }
}
