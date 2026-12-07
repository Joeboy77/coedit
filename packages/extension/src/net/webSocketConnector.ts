import type { ConnectRelaySocket } from '@coedit/core';
import { toBytes } from '@coedit/protocol';
import WebSocket, { type RawData } from 'ws';

export const connectWebSocket: ConnectRelaySocket = (url, handlers) => {
  const socket = new WebSocket(url);
  socket.on('open', () => {
    handlers.onOpen();
  });
  socket.on('message', (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      handlers.onMessage(toBytes(data));
    }
  });
  socket.on('close', (code: number, reason: Buffer) => {
    handlers.onClose(code, reason.toString());
  });
  socket.on('pong', () => {
    handlers.onPong?.();
  });
  socket.on('error', () => undefined);
  return {
    send: (bytes) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(bytes);
      }
    },
    ping: () => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.ping();
      }
    },
    close: () => {
      socket.close();
    },
  };
};

export function relayUrl(serverUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(serverUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null;
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/ws`;
  url.search = '';
  url.hash = '';
  return url.toString();
}
