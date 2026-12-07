import type { Server } from 'node:http';
import type { ServerConfig } from './config.js';
import { createHttpServer } from './httpServer.js';
import type { Logger } from './logger.js';
import { RoomRouter } from './relay/roomRouter.js';
import { attachRelay } from './relay/webSocketRelay.js';

export const HELLO_TIMEOUT_MS = 10_000;

export interface RelayServer {
  readonly http: Server;
  readonly router: RoomRouter;
  close(): Promise<void>;
}

export function createRelayServer(
  config: Pick<ServerConfig, 'maxParticipants' | 'maxMessageBytes'>,
  logger: Logger,
): RelayServer {
  const http = createHttpServer();
  const router = new RoomRouter({ maxParticipants: config.maxParticipants }, logger);
  const relay = attachRelay(http, router, {
    maxMessageBytes: config.maxMessageBytes,
    helloTimeoutMs: HELLO_TIMEOUT_MS,
  });
  return {
    http,
    router,
    close: async () => {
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
    },
  };
}
