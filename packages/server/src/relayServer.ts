import { WebClient } from './http/webClient.js';
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { AI_MESSAGE_TYPES, authAudience, initCrypto } from '@coedit/protocol';
import { AuditLog, NO_AUDIT, type AuditSink } from './audit.js';
import { AuthService } from './auth/authService.js';
import { githubVerifier, type VerifyGitHub } from './auth/github.js';
import { OidcClient, type OidcFetch } from './auth/oidc.js';
import { TokenSigner } from './auth/signedToken.js';
import type { ServerConfig } from './config.js';
import { apiRoutes } from './http/apiRoutes.js';
import { createHttpServer } from './httpServer.js';
import type { Logger } from './logger.js';
import { OPEN_POLICY, type RelayPolicy } from './policy.js';
import { RateLimiter, type RateLimit } from './rateLimiter.js';
import { RoomRouter } from './relay/roomRouter.js';
import { attachRelay } from './relay/webSocketRelay.js';
import { RoomDirectory } from './rooms/roomDirectory.js';
import { DAY_MS, KeepAlive } from './storage/keepAlive.js';
import type { KeepAliveStore } from './storage/keepAliveStore.js';
import { openKeepAliveStore } from './storage/openStore.js';

export const HELLO_TIMEOUT_MS = 10_000;
export const DEFAULT_GITHUB_API_URL = 'https://api.github.com';
export const SWEEP_INTERVAL_MS = 60_000;
export const RETENTION_INTERVAL_MS = 60 * 60_000;
export const DEFAULT_KEEP_ALIVE_MAX_ROOM_BYTES = 256 * 1_048_576;

export const RATE_LIMITS = {
  auth: { capacity: 30, refillPerMinute: 30 },
  rooms: { capacity: 10, refillPerMinute: 10 },
  joins: { capacity: 20, refillPerMinute: 20 },
} as const satisfies Record<string, RateLimit>;

export type RelayServerConfig = Pick<
  ServerConfig,
  'maxParticipants' | 'maxMessageBytes' | 'publicUrl' | 'trustProxy' | 'extensionId' | 'maxRooms'
> &
  Partial<
    Pick<
      ServerConfig,
      | 'serverSecret'
      | 'clientIpHeader'
      | 'proxyHops'
      | 'hostGraceSeconds'
      | 'githubApiUrl'
      | 'dbPath'
      | 'databaseUrl'
      | 'roomRetentionDays'
      | 'keepAliveMaxRoomBytes'
      | 'ssoClientSecret'
      | 'auditExportToken'
      | 'webClientDir'
      | 'portsOrigin'
    >
  > & { readonly policy?: RelayPolicy };

export interface RelayTimeouts {
  readonly helloTimeoutMs?: number;
  readonly approvalTimeoutMs?: number;
  readonly hostGraceMs?: number;
  readonly heartbeatMs?: number;
  readonly verifyGitHub?: VerifyGitHub;
  readonly store?: KeepAliveStore;
  readonly oidcFetch?: OidcFetch;
}

async function storeFor(
  config: RelayServerConfig,
  timeouts: RelayTimeouts,
): Promise<KeepAliveStore | null> {
  if (timeouts.store !== undefined) {
    return timeouts.store;
  }
  if (config.databaseUrl === undefined && config.dbPath === undefined) {
    return null;
  }
  return openKeepAliveStore({
    dbPath: config.dbPath ?? ':memory:',
    ...(config.databaseUrl === undefined ? {} : { databaseUrl: config.databaseUrl }),
  });
}

export interface RelayServer {
  readonly http: Server;
  readonly router: RoomRouter;
  readonly auth: AuthService;
  readonly directory: RoomDirectory;
  readonly keepAlive: KeepAlive | null;
  readonly audit: AuditLog | null;
  close(): Promise<void>;
}

export async function createRelayServer(
  config: RelayServerConfig,
  logger: Logger,
  timeouts: RelayTimeouts = {},
): Promise<RelayServer> {
  await initCrypto();
  const policy = config.policy ?? OPEN_POLICY;
  const auditLog =
    policy.audit === undefined
      ? null
      : new AuditLog(policy.audit.path, policy.audit.retentionDays, () => {
          logger.error('audit_write_failed');
        });
  const audit: AuditSink = auditLog ?? NO_AUDIT;
  const auth = new AuthService(
    new TokenSigner(config.serverSecret ?? randomBytes(32)),
    authAudience(config.publicUrl),
  );
  const hostGraceMs = timeouts.hostGraceMs ?? (config.hostGraceSeconds ?? 300) * 1_000;
  const webClient =
    config.webClientDir === undefined
      ? null
      : await WebClient.load(config.webClientDir, config.publicUrl, config.portsOrigin ?? null);
  const store = await storeFor(config, timeouts);
  let keepAlive: KeepAlive | null = null;
  const directory = new RoomDirectory({
    maxRooms: config.maxRooms,
    idleRoomMs: hostGraceMs,
    onSavedChange: (roomId) => {
      void keepAlive?.persist(roomId);
    },
  });
  if (store !== null) {
    keepAlive = new KeepAlive({
      store,
      directory,
      logger,
      maxRoomBytes: config.keepAliveMaxRoomBytes ?? DEFAULT_KEEP_ALIVE_MAX_ROOM_BYTES,
      retentionMs: (policy.retentionDays ?? config.roomRetentionDays ?? 30) * DAY_MS,
    });
    const restored = await keepAlive.restore();
    logger.info('keep_alive_ready', { store: store.kind, restored });
  }
  const router = new RoomRouter(
    {
      maxParticipants: policy.maxParticipants ?? config.maxParticipants,
      hostGraceMs,
      maxMessageBytes: config.maxMessageBytes,
      ...(timeouts.approvalTimeoutMs === undefined
        ? {}
        : { approvalTimeoutMs: timeouts.approvalTimeoutMs }),
    },
    logger,
    {
      audit,
      identify: (token) => auth.identify(token),
      directory,
      joinLimiter: new RateLimiter(RATE_LIMITS.joins),
      ...(keepAlive === null ? {} : { keepAlive }),
      ...(policy.ai.mode === 'forbid' ? { blockedTypes: new Set<string>(AI_MESSAGE_TYPES) } : {}),
    },
  );
  const addressPolicy = {
    trustProxy: config.trustProxy,
    ...(config.clientIpHeader === undefined ? {} : { clientIpHeader: config.clientIpHeader }),
    ...(config.proxyHops === undefined ? {} : { proxyHops: config.proxyHops }),
  };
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
        void keepAlive?.forget(roomId);
      },
      setKeepAlive: async (roomId, on) => {
        if (keepAlive === null) {
          return false;
        }
        await (on ? keepAlive.enable(roomId) : keepAlive.disable(roomId));
        router.keepAliveChanged(roomId);
        return true;
      },
      landing: {
        publicUrl: config.publicUrl,
        extensionId: config.extensionId,
        webClient: webClient !== null,
      },
      webClient,
      policy,
      audit,
      auditLog,
      auditExportToken: config.auditExportToken ?? null,
      oidc:
        policy.sso === undefined
          ? null
          : new OidcClient(
              policy.sso,
              config.ssoClientSecret,
              config.publicUrl,
              ...(timeouts.oidcFetch === undefined ? [] : [timeouts.oidcFetch]),
            ),
    }),
    addressPolicy,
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
    addressPolicy,
  });
  const sweeper = setInterval(() => {
    const removed = directory.sweep();
    for (const roomId of removed) {
      audit.record({ event: 'room_expired', roomId });
    }
    if (removed.length > 0) {
      logger.info('rooms_expired', { count: removed.length });
    }
  }, SWEEP_INTERVAL_MS);
  sweeper.unref();
  const expireStored = async (): Promise<void> => {
    if (keepAlive === null) {
      return;
    }
    const removed = await keepAlive.expire();
    for (const roomId of removed) {
      router.endRoom(roomId);
      directory.delete(roomId);
      audit.record({ event: 'room_expired', roomId });
    }
    if (removed.length > 0) {
      logger.info('keep_alive_rooms_expired', { count: removed.length });
    }
  };
  const retention = setInterval(() => {
    expireStored().catch(() => {
      logger.error('keep_alive_expiry_failed');
    });
    void auditLog?.prune();
  }, RETENTION_INTERVAL_MS);
  retention.unref();
  let closing: Promise<void> | null = null;
  const shutDown = async (): Promise<void> => {
    clearInterval(sweeper);
    clearInterval(retention);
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
    await keepAlive?.close();
    await auditLog?.flush();
  };
  return {
    http,
    router,
    auth,
    directory,
    keepAlive,
    audit: auditLog,
    close: () => {
      closing ??= shutDown();
      return closing;
    },
  };
}
