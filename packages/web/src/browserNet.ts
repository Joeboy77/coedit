import type { ConnectRelaySocket, HttpFetch } from '@coedit/core';

export const browserSocket: ConnectRelaySocket = (url, handlers) => {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  socket.addEventListener('open', () => {
    handlers.onOpen();
  });
  socket.addEventListener('message', (event: { readonly data: unknown }) => {
    if (event.data instanceof ArrayBuffer) {
      handlers.onMessage(new Uint8Array(event.data));
    }
  });
  socket.addEventListener('close', (event) => {
    handlers.onClose(event.code, event.reason);
  });
  return {
    send: (bytes) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(new Uint8Array(bytes));
      }
    },
    close: () => {
      socket.close();
    },
  };
};

export const browserFetch: HttpFetch = async (url, request) => {
  const response = await fetch(url, {
    method: request.method,
    headers: request.headers,
    credentials: 'omit',
    ...(request.body === undefined ? {} : { body: request.body }),
  });
  return { status: response.status, json: () => response.json() as Promise<unknown> };
};
