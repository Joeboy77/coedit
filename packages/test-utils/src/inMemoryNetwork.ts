import { randomBytes } from 'node:crypto';
import type { ConnectRelaySocket, RelaySocket, Scheduler } from '@coedit/core';
import {
  generateDeviceKeyPair,
  signChallenge,
  toBase64Url,
  type DeviceKeyPair,
} from '@coedit/protocol';
import { AuthService, TokenSigner } from '@coedit/server/auth';
import { createLogger } from '@coedit/server/logger';
import { RateLimiter } from '@coedit/server/rateLimiter';
import { RoomDirectory, type CreatedRoom } from '@coedit/server/roomDirectory';
import { KeepAlive } from '@coedit/server/keepAlive';
import { RoomRouter, type Connection } from '@coedit/server/roomRouter';
import { openSqliteStore } from '@coedit/server/sqliteStore';
import { pickIndex, type Random } from './random.js';

export const MEMORY_AUDIENCE = 'https://memory.invalid';

export interface Identity {
  readonly userId: string;
  readonly token: string;
  readonly keys: DeviceKeyPair;
}

export interface NetworkLink {
  readonly id: number;
  readonly toServer: Uint8Array[];
  readonly toClient: (() => void)[];
  open: boolean;
}

interface InternalLink extends NetworkLink {
  connection: Connection | null;
  onClose: (code: number, reason: string) => void;
}

export interface InMemoryNetworkOptions {
  readonly maxParticipants?: number;
  readonly scheduler?: Scheduler;
  readonly hostGraceMs?: number;
  readonly keepAlive?: boolean;
  readonly maxMessageBytes?: number;
}

export class InMemoryNetwork {
  readonly router: RoomRouter;
  readonly auth = new AuthService(new TokenSigner(randomBytes(32)), MEMORY_AUDIENCE);
  readonly directory: RoomDirectory;
  readonly keepAlive: KeepAlive | null;
  readonly frames: Uint8Array[] = [];
  private readonly links: InternalLink[] = [];
  private nextId = 0;

  constructor(options: InMemoryNetworkOptions = {}) {
    const { scheduler } = options;
    const logger = createLogger(() => undefined);
    let keepAlive: KeepAlive | null = null;
    this.directory = new RoomDirectory({
      maxRooms: 1_000,
      idleRoomMs: 3_600_000,
      onSavedChange: (roomId) => {
        void keepAlive?.persist(roomId);
      },
    });
    if (options.keepAlive === true) {
      keepAlive = new KeepAlive({
        store: openSqliteStore(':memory:'),
        directory: this.directory,
        logger,
        maxRoomBytes: 64 * 1_048_576,
        retentionMs: 30 * 24 * 60 * 60_000,
      });
    }
    this.keepAlive = keepAlive;
    this.router = new RoomRouter(
      {
        maxParticipants: options.maxParticipants ?? 25,
        ...(options.hostGraceMs === undefined ? {} : { hostGraceMs: options.hostGraceMs }),
        ...(options.maxMessageBytes === undefined
          ? {}
          : { maxMessageBytes: options.maxMessageBytes }),
      },
      logger,
      {
        identify: (token) => this.auth.identify(token),
        directory: this.directory,
        ...(keepAlive === null ? {} : { keepAlive }),
        joinLimiter: new RateLimiter({ capacity: 1_000_000, refillPerMinute: 1_000_000 }),
        ...(scheduler === undefined
          ? {}
          : { schedule: (callback, delayMs) => scheduler.schedule(callback, delayMs) }),
      },
    );
  }

  async keepRoomAlive(roomId: string): Promise<void> {
    if (this.keepAlive === null) {
      throw new Error('This network has no keep-alive store.');
    }
    await this.keepAlive.enable(roomId);
    this.router.keepAliveChanged(roomId);
  }

  signIn(name: string, keys: DeviceKeyPair = generateDeviceKeyPair()): Identity {
    const { challenge } = this.auth.issueChallenge();
    const session = this.auth.authenticate({
      publicKey: toBase64Url(keys.publicKey),
      challenge,
      signature: toBase64Url(signChallenge(keys.secretKey, MEMORY_AUDIENCE, challenge)),
      name,
    });
    if (typeof session === 'string') {
      throw new Error(`Sign in failed: ${session}`);
    }
    return { userId: session.userId, token: session.token, keys };
  }

  createRoom(host: Identity): CreatedRoom {
    const room = this.directory.create(host.userId);
    if (room === null) {
      throw new Error('The in-memory relay is full.');
    }
    return room;
  }

  get latestLink(): NetworkLink | undefined {
    return this.links.at(-1);
  }

  get pendingCount(): number {
    return this.links.reduce((sum, link) => sum + link.toServer.length + link.toClient.length, 0);
  }

  readonly connect: ConnectRelaySocket = (_url, handlers): RelaySocket => {
    const link: InternalLink = {
      id: this.nextId,
      toServer: [],
      toClient: [],
      open: true,
      connection: null,
      onClose: (code, reason) => {
        handlers.onClose(code, reason);
      },
    };
    this.nextId += 1;
    link.connection = this.router.connect({
      send: (bytes) => {
        if (link.open) {
          link.toClient.push(() => {
            handlers.onMessage(bytes);
          });
        }
      },
      close: (code, reason) => {
        this.sever(link, code, reason);
      },
    });
    link.toClient.push(() => {
      handlers.onOpen();
    });
    this.links.push(link);
    return {
      send: (bytes) => {
        if (link.open) {
          this.frames.push(bytes);
          link.toServer.push(bytes);
        }
      },
      close: () => {
        this.sever(link, 1000, 'client_closed');
      },
    };
  };

  sever(target: NetworkLink, code = 1006, reason = 'network_lost'): void {
    const link = this.links.find((candidate) => candidate.id === target.id);
    if (!link?.open) {
      return;
    }
    link.open = false;
    link.toServer.length = 0;
    link.toClient.length = 0;
    link.connection?.disconnect();
    link.toClient.push(() => {
      link.onClose(code, reason);
    });
  }

  step(random: Random): boolean {
    const busy = this.links.filter((link) => link.toServer.length + link.toClient.length > 0);
    if (busy.length === 0) {
      return false;
    }
    const link = busy[pickIndex(random, busy.length)];
    if (link === undefined) {
      return false;
    }
    const towardServer = link.toServer.length > 0 && (link.toClient.length === 0 || random() < 0.5);
    if (towardServer) {
      const bytes = link.toServer.shift();
      if (bytes !== undefined && link.open) {
        link.connection?.receive(bytes);
      }
    } else {
      link.toClient.shift()?.();
    }
    return true;
  }

  deliver(steps: number, random: Random): void {
    for (let index = 0; index < steps && this.step(random); index += 1) {
      continue;
    }
  }

  deliverAll(random: Random = Math.random, limit = 1_000_000): void {
    for (let delivered = 0; this.step(random); delivered += 1) {
      if (delivered >= limit) {
        throw new Error('Network did not quiesce.');
      }
    }
  }
}
