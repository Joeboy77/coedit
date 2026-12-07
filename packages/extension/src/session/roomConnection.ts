import { DocRegistry, RoomClient, type CloseInfo } from '@coedit/core';
import type { SessionEnvironment } from './session.js';

export interface RoomConnection {
  readonly client: RoomClient;
  readonly registry: DocRegistry;
  close(): void;
}

export async function openRoomConnection(
  environment: SessionEnvironment,
  roomId: string,
  key: Uint8Array,
  onClose: (info: CloseInfo) => void,
): Promise<RoomConnection> {
  const client = new RoomClient({
    url: environment.relayUrl,
    roomId,
    userId: environment.userId,
    key,
    clientVersion: environment.clientVersion,
    connect: environment.connect,
  });
  const registry = new DocRegistry({
    send: (type, docId, payload, to) => {
      client.send(type, docId, payload, to);
    },
  });
  client.onMessage.on((message) => {
    registry.handleMessage(message);
  });
  client.onClose.on(onClose);
  await client.connect();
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
