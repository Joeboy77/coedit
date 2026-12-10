import { randomBytes } from 'node:crypto';
import { decodeEnvelope, initCrypto, type Credential, type Envelope } from '@coedit/protocol';
import { AuthService } from '../../src/auth/authService.js';
import { TokenSigner } from '../../src/auth/signedToken.js';
import { createLogger } from '../../src/logger.js';
import { RateLimiter } from '../../src/rateLimiter.js';
import { RoomRouter, type Connection, type Peer } from '../../src/relay/roomRouter.js';
import { RoomDirectory, type CreatedRoom } from '../../src/rooms/roomDirectory.js';
import { KeepAlive } from '../../src/storage/keepAlive.js';
import type { KeepAliveStore } from '../../src/storage/keepAliveStore.js';
import { openSqliteStore } from '../../src/storage/sqliteStore.js';
import { helloFrame } from './frames.js';
import { signIn, TEST_AUDIENCE, type TestUser } from './identity.js';

export class FakePeer implements Peer {
  readonly received: Uint8Array[] = [];
  closed: { code: number; reason: string } | null = null;
  onClosed: (() => void) | null = null;

  send(bytes: Uint8Array): void {
    this.received.push(bytes);
  }

  close(code: number, reason: string): void {
    if (this.closed !== null) {
      return;
    }
    this.closed = { code, reason };
    this.onClosed?.();
  }

  envelopes(): Envelope[] {
    return this.received.map((bytes) => {
      const result = decodeEnvelope(bytes);
      if (!result.ok) {
        throw new Error(result.reason);
      }
      return result.envelope;
    });
  }

  types(): string[] {
    return this.envelopes().map((envelope) => envelope.type);
  }

  clear(): void {
    this.received.length = 0;
  }
}

export interface Client {
  readonly user: TestUser;
  readonly peer: FakePeer;
  readonly connection: Connection;
}

export interface FixtureOptions {
  readonly maxParticipants?: number;
  readonly joinsPerMinute?: number;
  readonly keepAlive?: { readonly maxRoomBytes?: number; readonly maxMessageBytes?: number };
  readonly blockedTypes?: ReadonlySet<string>;
}

interface Timer {
  readonly callback: () => void;
  cancelled: boolean;
}

export interface RouterFixture {
  readonly auth: AuthService;
  readonly directory: RoomDirectory;
  readonly router: RoomRouter;
  readonly keepAlive: KeepAlive | null;
  readonly store: KeepAliveStore | null;
  readonly logLines: string[];
  readonly user: (name: string) => TestUser;
  readonly connect: (
    roomId: string,
    who: TestUser,
    credential: Credential,
    address?: string,
  ) => Client;
  readonly host: (name?: string) => { room: CreatedRoom; client: Client };
  readonly invite: (room: CreatedRoom, who: TestUser, address?: string) => Client;
  readonly fireTimers: () => void;
}

export async function routerFixture(options: FixtureOptions = {}): Promise<RouterFixture> {
  await initCrypto();
  const logLines: string[] = [];
  const auth = new AuthService(new TokenSigner(randomBytes(32)), TEST_AUDIENCE);
  const logger = createLogger((line) => logLines.push(line));
  let keepAlive: KeepAlive | null = null;
  const directory = new RoomDirectory({
    maxRooms: 100,
    idleRoomMs: 60_000,
    onSavedChange: (roomId) => {
      void keepAlive?.persist(roomId);
    },
  });
  const store = options.keepAlive === undefined ? null : openSqliteStore(':memory:');
  if (store !== null) {
    keepAlive = new KeepAlive({
      store,
      directory,
      logger,
      maxRoomBytes: options.keepAlive?.maxRoomBytes ?? 1_048_576,
      retentionMs: 30 * 24 * 60 * 60_000,
    });
  }
  const timers: Timer[] = [];
  const router = new RoomRouter(
    {
      maxParticipants: options.maxParticipants ?? 25,
      approvalTimeoutMs: 1_000,
      ...(options.keepAlive?.maxMessageBytes === undefined
        ? {}
        : { maxMessageBytes: options.keepAlive.maxMessageBytes }),
    },
    logger,
    {
      identify: (token) => auth.identify(token),
      directory,
      ...(keepAlive === null ? {} : { keepAlive }),
      ...(options.blockedTypes === undefined ? {} : { blockedTypes: options.blockedTypes }),
      joinLimiter: new RateLimiter({
        capacity: options.joinsPerMinute ?? 1_000,
        refillPerMinute: options.joinsPerMinute ?? 1_000,
      }),
      schedule: (callback) => {
        const timer: Timer = { callback, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
    },
  );

  const user = (name: string): TestUser => signIn(auth, name);

  const connect = (
    roomId: string,
    who: TestUser,
    credential: Credential,
    address = '10.0.0.1',
  ): Client => {
    const peer = new FakePeer();
    const connection = router.connect(peer, { address });
    peer.onClosed = () => {
      connection.disconnect();
    };
    connection.receive(helloFrame({ roomId, userId: who.userId, token: who.token, credential }));
    return { user: who, peer, connection };
  };

  const host = (name = 'Host'): { room: CreatedRoom; client: Client } => {
    const who = user(name);
    const room = directory.create(who.userId);
    if (room === null) {
      throw new Error('room limit');
    }
    return { room, client: connect(room.roomId, who, { kind: 'host', hostToken: room.hostToken }) };
  };

  const invite = (room: CreatedRoom, who: TestUser, address?: string): Client =>
    connect(room.roomId, who, { kind: 'invite', inviteToken: room.invite.inviteToken }, address);

  const fireTimers = (): void => {
    for (const timer of timers.splice(0)) {
      if (!timer.cancelled) {
        timer.callback();
      }
    }
  };

  return {
    auth,
    directory,
    router,
    keepAlive,
    store,
    logLines,
    user,
    connect,
    host,
    invite,
    fireTimers,
  };
}
