import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  CLOSE_CODES,
  decodeEnvelope,
  encodeControlEnvelope,
  SERVER_ID,
  toBytes,
} from '@coedit/protocol';
import { remoteAddress, type AddressPolicy } from '../httpServer.js';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { RoomRouter } from './roomRouter.js';

export const RELAY_PATH = '/v1/ws';

const UNSUPPORTED_DATA = 1003;
export const HEARTBEAT_INTERVAL_MS = 15_000;

export interface RelayOptions {
  readonly maxMessageBytes: number;
  readonly helloTimeoutMs: number;
  readonly addressPolicy: AddressPolicy;
  readonly heartbeatMs?: number;
}

export interface AttachedRelay {
  close(): Promise<void>;
}

function pathOf(request: IncomingMessage): string {
  return new URL(request.url ?? '/', 'http://relay.invalid').pathname;
}

export function attachRelay(
  server: Server,
  router: RoomRouter,
  options: RelayOptions,
): AttachedRelay {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: options.maxMessageBytes });
  const answered = new WeakMap<WebSocket, boolean>();
  const heartbeat = setInterval(() => {
    for (const client of sockets.clients) {
      if (answered.get(client) === false) {
        client.terminate();
        continue;
      }
      answered.set(client, false);
      client.ping();
    }
  }, options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (pathOf(request) !== RELAY_PATH) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(request, socket, head, (webSocket) => {
      serve(webSocket, remoteAddress(request, options.addressPolicy));
    });
  };

  const serve = (webSocket: WebSocket, address: string): void => {
    let roomId: string | null = null;
    const connection = router.connect(
      {
        send: (bytes) => {
          webSocket.send(bytes);
        },
        close: (code, reason) => {
          if (roomId !== null && webSocket.readyState === webSocket.OPEN) {
            webSocket.send(
              encodeControlEnvelope({
                type: 'goodbye',
                roomId,
                from: SERVER_ID,
                seq: 0,
                body: { code, reason: reason.slice(0, 123) },
              }),
            );
          }
          webSocket.close(code, reason);
        },
      },
      { address },
    );
    answered.set(webSocket, true);
    webSocket.on('pong', () => {
      answered.set(webSocket, true);
    });
    const helloTimer = setTimeout(() => {
      if (!connection.greeted) {
        webSocket.close(CLOSE_CODES.helloTimeout, 'helloTimeout');
      }
    }, options.helloTimeoutMs);
    webSocket.on('message', (data: RawData, isBinary: boolean) => {
      if (!isBinary) {
        webSocket.close(UNSUPPORTED_DATA, 'binary_only');
        return;
      }
      const bytes = toBytes(data);
      if (roomId === null) {
        const decoded = decodeEnvelope(bytes);
        roomId = decoded.ok ? decoded.envelope.roomId : null;
      }
      connection.receive(bytes);
    });
    webSocket.on('error', () => {
      webSocket.terminate();
    });
    webSocket.on('close', () => {
      clearTimeout(helloTimer);
      connection.disconnect();
    });
  };

  server.on('upgrade', onUpgrade);

  return {
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(heartbeat);
        server.off('upgrade', onUpgrade);
        for (const client of sockets.clients) {
          client.terminate();
        }
        sockets.close(() => {
          resolve();
        });
      }),
  };
}
