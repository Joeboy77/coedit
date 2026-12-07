import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { authAudience, initCrypto } from '@coedit/protocol';
import { AuthService } from './auth/authService.js';
import { githubVerifier, type VerifyGitHub } from './auth/github.js';
import { TokenSigner } from './auth/signedToken.js';
import type { ServerConfig } from './config.js';
import { apiRoutes } from './http/apiRoutes.js';
import { createHttpServer } from './httpServer.js';
import type { Logger } from './logger.js';
import { RateLimiter, type RateLimit } from './rateLimiter.js';
import { RoomRouter } from './relay/roomRouter.js';
import { attachRelay } from './relay/webSocketRelay.js';
import { RoomDirectory } from './rooms/roomDirectory.js';

export const HELLO_TIMEOUT_MS = 10_000;
export const DEFAULT_GITHUB_API_URL = 'https://api.github.com';
export const SWEEP_INTERVAL_MS = 60_000;

export const RATE_LIMITS = {
  auth: { capacity: 30, refillPerMinute: 30 },
  rooms: { capacity: 10, refillPerMinute: 10 },
  joins: { capacity: 20, refillPerMinute: 20 },
} as const satisfies Record<string, RateLimit>;

export type RelayServerConfig = Pick<
  ServerConfig,
  'maxParticipants' | 'maxMessageBytes' | 'publicUrl' | 'trustProxy' | 'extensionId' | 'maxRooms'
> &
  Partial<Pick<ServerConfig, 'serverSecret' | 'hostGraceSeconds' | 'githubApiUrl'>>;

export interface RelayTimeouts {
  readonly helloTimeoutMs?: number;
  readonly approvalTimeoutMs?: number;
  readonly hostGraceMs?: number;
  readonly heartbeatMs?: number;
  readonly verifyGitHub?: VerifyGitHub;
}

export interface RelayServer {
  readonly http: Server;
  readonly router: RoomRouter;
  readonly auth: AuthService;
  readonly directory: RoomDirectory;
  close(): Promise<void>;
}

export async function createRelayServer(
  config: RelayServerConfig,
  logger: Logger,
  timeouts: RelayTimeouts = {},
): Promise<RelayServer> {
  await initCrypto();
  const auth = new AuthService(
    new TokenSigner(config.serverSecret ?? randomBytes(32)),
    authAudience(config.publicUrl),
  );
  const hostGraceMs = timeouts.hostGraceMs ?? (config.hostGraceSeconds ?? 300) * 1_000;
  const directory = new RoomDirectory({
    maxRooms: config.maxRooms,
    idleRoomMs: hostGraceMs,
  });
  const router = new RoomRouter(
    {
      maxParticipants: config.maxParticipants,
      hostGraceMs,
      ...(timeouts.approvalTimeoutMs === undefined
        ? {}
        : { approvalTimeoutMs: timeouts.approvalTimeoutMs }),
    },
    logger,
    {
      identify: (token) => auth.identify(token),
      directory,
      joinLimiter: new RateLimiter(RATE_LIMITS.joins),
    },
  );
  const http = createHttpServer(
    apiRoutes({
      auth,
      verifyGitHub:
        timeouts.verifyGitHub ?? githubVerifier(config.githubApiUrl ?? DEFAULT_GITHUB_API_URL),
      directory,
      authLimiter: new RateLimiter(RATE_LIMITS.auth),
      roomLimiter: new RateLimiter(RATE_LIMITS.rooms),
      onRoomDeleted: (roomId) => {
        router.endRoom(roomId);
      },
      landing: { publicUrl: config.publicUrl, extensionId: config.extensionId },
    }),
    config.trustProxy,
    (error) => {
      logger.error('request_failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    },
  );
  const relay = attachRelay(http, router, {
    maxMessageBytes: config.maxMessageBytes,
    helloTimeoutMs: timeouts.helloTimeoutMs ?? HELLO_TIMEOUT_MS,
    ...(timeouts.heartbeatMs === undefined ? {} : { heartbeatMs: timeouts.heartbeatMs }),
    trustProxy: config.trustProxy,
  });
  const sweeper = setInterval(() => {
    const removed = directory.sweep();
    if (removed.length > 0) {
      logger.info('rooms_expired', { count: removed.length });
    }
  }, SWEEP_INTERVAL_MS);
  sweeper.unref();
  let closing: Promise<void> | null = null;
  const shutDown = async (): Promise<void> => {
    clearInterval(sweeper);
    await relay.close();
    await new Promise<void>((resolve, reject) => {
      http.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  };
  return {
    http,
    router,
    auth,
    directory,
    close: () => {
      closing ??= shutDown();
      return closing;
    },
  };
}
