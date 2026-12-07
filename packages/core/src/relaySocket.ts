export interface RelaySocket {
  send(bytes: Uint8Array): void;
  close(): void;
  ping?(): void;
}

export interface RelaySocketHandlers {
  onOpen(): void;
  onMessage(bytes: Uint8Array): void;
  onClose(code: number, reason: string): void;
  onPong?(): void;
}

export type ConnectRelaySocket = (url: string, handlers: RelaySocketHandlers) => RelaySocket;
