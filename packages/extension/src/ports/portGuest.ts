import { createServer, type Server, type Socket } from 'node:net';
import {
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  fromBase64,
  readSharedPorts,
  ROOM_MAPS,
  toBase64,
  type ReceivedMessage,
  type RoomClient,
  type SharedPort,
  type Unsubscribe,
} from '@coedit/core';
import { randomId } from '@coedit/protocol';
import type * as Y from 'yjs';
import { splitBytes } from './portHost.js';

export type GuestPortClient = Pick<RoomClient, 'send' | 'onMessage'>;

export interface PortGuestOptions {
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly hostUserId: string;
  readonly client: GuestPortClient;
}

export interface ForwardedPort {
  readonly port: number;
  readonly localPort: number;
}

interface Listener {
  readonly server: Server;
  readonly localPort: number;
}

interface GuestStream {
  readonly port: number;
  readonly socket: Socket;
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const address = server.address();
      resolve(typeof address === 'object' && address !== null ? address.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

export class PortGuest {
  readonly onDidChange = new Emitter<undefined>();
  private readonly listeners = new Map<number, Listener>();
  private readonly streams = new Map<string, GuestStream>();
  private readonly unsubscribes: Unsubscribe[] = [];
  private disposed = false;

  constructor(private readonly options: PortGuestOptions) {
    const map = options.roomDoc.getMap<unknown>(ROOM_MAPS.ports);
    const onPorts = (): void => {
      const shared = readSharedPorts(options.roomDoc);
      for (const port of [...this.listeners.keys()]) {
        if (!shared.has(port)) {
          this.close(port);
        }
      }
      this.onDidChange.emit(undefined);
    };
    map.observe(onPorts);
    this.unsubscribes.push(
      () => {
        map.unobserve(onPorts);
      },
      options.client.onMessage.on((message) => {
        if (message.docId === options.roomId && message.from === options.hostUserId) {
          this.receive(message);
        }
      }),
    );
  }

  shared(): SharedPort[] {
    return [...readSharedPorts(this.options.roomDoc).values()].sort(
      (left, right) => left.port - right.port,
    );
  }

  forwarded(): ForwardedPort[] {
    return [...this.listeners].map(([port, listener]) => ({ port, localPort: listener.localPort }));
  }

  async open(port: number): Promise<number> {
    const known = this.listeners.get(port);
    if (known !== undefined) {
      return known.localPort;
    }
    if (!readSharedPorts(this.options.roomDoc).has(port)) {
      throw new Error(`The host is not sharing port ${String(port)}.`);
    }
    const server = createServer((socket) => {
      this.connect(port, socket);
    });
    const localPort = await listen(server, port).catch(() => listen(server, 0));
    if (this.disposed) {
      server.close();
      throw new Error('The session ended.');
    }
    this.listeners.set(port, { server, localPort });
    this.onDidChange.emit(undefined);
    return localPort;
  }

  close(port: number): void {
    const listener = this.listeners.get(port);
    if (listener === undefined) {
      return;
    }
    this.listeners.delete(port);
    listener.server.close();
    for (const [streamId, stream] of [...this.streams]) {
      if (stream.port === port) {
        this.end(streamId, true);
      }
    }
    this.onDidChange.emit(undefined);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    for (const port of [...this.listeners.keys()]) {
      this.close(port);
    }
    this.onDidChange.clear();
  }

  private connect(port: number, socket: Socket): void {
    const streamId = randomId();
    this.streams.set(streamId, { port, socket });
    const { client, roomId, hostUserId } = this.options;
    client.send(
      'port-open',
      roomId,
      encodeFilePayload('port-open', { streamId, port }),
      hostUserId,
    );
    socket.on('data', (data: Buffer) => {
      for (const chunk of splitBytes(data)) {
        client.send(
          'port-data',
          roomId,
          encodeFilePayload('port-data', { streamId, data: toBase64(chunk) }),
          hostUserId,
        );
      }
    });
    socket.on('error', () => {
      this.end(streamId, true);
    });
    socket.on('close', () => {
      this.end(streamId, true);
    });
  }

  private receive(message: ReceivedMessage): void {
    if (message.type === 'port-data') {
      const payload = decodeFilePayload('port-data', message.payload);
      const stream = payload === null ? undefined : this.streams.get(payload.streamId);
      if (payload !== null && stream !== undefined) {
        stream.socket.write(fromBase64(payload.data));
      }
    } else if (message.type === 'port-close') {
      const payload = decodeFilePayload('port-close', message.payload);
      if (payload !== null) {
        this.end(payload.streamId, false);
      }
    }
  }

  private end(streamId: string, tellHost: boolean): void {
    const stream = this.streams.get(streamId);
    if (stream === undefined) {
      return;
    }
    this.streams.delete(streamId);
    stream.socket.end();
    stream.socket.destroy();
    if (tellHost) {
      this.options.client.send(
        'port-close',
        this.options.roomId,
        encodeFilePayload('port-close', { streamId, reason: 'done' }),
        this.options.hostUserId,
      );
    }
  }
}
