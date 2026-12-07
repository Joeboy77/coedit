import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { toBytes } from '@coedit/protocol';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { CLOSE_CODES, type RoomRouter } from './roomRouter.js';

export const RELAY_PATH = '/v1/ws';

const UNSUPPORTED_DATA = 1003;

export interface RelayOptions {
  readonly maxMessageBytes: number;
  readonly helloTimeoutMs: number;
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

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (pathOf(request) !== RELAY_PATH) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(request, socket, head, (webSocket) => {
      serve(webSocket);
    });
  };

  const serve = (webSocket: WebSocket): void => {
    const connection = router.connect({
      send: (bytes) => {
        webSocket.send(bytes);
      },
      close: (code, reason) => {
        webSocket.close(code, reason);
      },
    });
    const helloTimer = setTimeout(() => {
      if (!connection.joined) {
        webSocket.close(CLOSE_CODES.helloTimeout, 'hello_timeout');
      }
    }, options.helloTimeoutMs);
    webSocket.on('message', (data: RawData, isBinary: boolean) => {
      if (!isBinary) {
        webSocket.close(UNSUPPORTED_DATA, 'binary_only');
        return;
      }
      connection.receive(toBytes(data));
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
