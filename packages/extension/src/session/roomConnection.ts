import { DocRegistry, RoomClient, type CloseInfo } from '@coedit/core';
import type { Credential } from '@coedit/protocol';
import { LOW_DATA_BATCH_MS, lowDataMode } from './networkMode.js';
import type { SessionEnvironment } from './session.js';

export interface RoomConnection {
  readonly client: RoomClient;
  readonly registry: DocRegistry;
  close(): void;
}

export interface RoomConnectionOptions {
  readonly roomId: string;
  readonly key: Uint8Array;
  readonly credential: Credential;
  readonly onClose: (info: CloseInfo) => void;
  readonly onPending?: (timeoutMs: number) => void;
  readonly signal?: AbortSignal;
}

export async function openRoomConnection(
  environment: SessionEnvironment,
  options: RoomConnectionOptions,
): Promise<RoomConnection> {
  const client = new RoomClient({
    url: environment.relayUrl,
    roomId: options.roomId,
    userId: environment.userId,
    key: options.key,
    clientVersion: environment.clientVersion,
    token: environment.token,
    credential: options.credential,
    connect: environment.connect,
    refreshToken: environment.refreshToken,
  });
  const registry = new DocRegistry(
    {
      send: (type, docId, payload, to) => {
        client.send(type, docId, payload, to);
      },
    },
    lowDataMode() ? { batchDelayMs: LOW_DATA_BATCH_MS } : {},
  );
  client.onMessage.on((message) => {
    registry.handleMessage(message);
  });
  client.onConnectionChange.on((state) => {
    if (state === 'open') {
      registry.resync();
    }
  });
  client.onClose.on(options.onClose);
  if (options.onPending !== undefined) {
    client.onPending.on(options.onPending);
  }
  const abort = (): void => {
    client.close();
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    await client.connect();
  } finally {
    options.signal?.removeEventListener('abort', abort);
  }
  return {
    client,
    registry,
    close: () => {
      registry.flush();
      registry.dispose();
      client.onClose.clear();
      client.close();
    },
  };
}
