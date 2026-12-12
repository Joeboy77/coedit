import { randomId } from '@coedit/protocol';
import type * as Y from 'yjs';
import { Emitter, type Unsubscribe } from '../emitter.js';
import {
  decodeFilePayload,
  encodeFilePayload,
  fromBase64,
  PORT_CHUNK_BYTES,
  toBase64,
  type PortCloseReason,
} from '../files/fileMessages.js';
import type { ReceivedMessage, RoomClient } from '../roomClient.js';
import { ROOM_MAPS } from '../roomDocument.js';
import { readSharedPorts, type SharedPort } from './portRoom.js';

export type StreamEnd = PortCloseReason | 'ended';

export type PortStreamClient = Pick<RoomClient, 'send' | 'onMessage'>;

export interface PortStreamsOptions {
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly hostUserId: string;
  readonly client: PortStreamClient;
  readonly newId?: () => string;
}

export interface PortStream {
  readonly streamId: string;
  readonly port: number;
  readonly onData: Emitter<Uint8Array>;
  readonly onClose: Emitter<StreamEnd>;
  write(bytes: Uint8Array): void;
  end(): void;
}

export function splitBytes(bytes: Uint8Array, size = PORT_CHUNK_BYTES): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    chunks.push(bytes.subarray(offset, offset + size));
  }
  return chunks;
}

class TunnelStream implements PortStream {
  readonly onData = new Emitter<Uint8Array>();
  readonly onClose = new Emitter<StreamEnd>();
  private closed = false;

  constructor(
    readonly streamId: string,
    readonly port: number,
    private readonly sendData: (bytes: Uint8Array) => void,
    private readonly finish: (stream: TunnelStream, tellHost: boolean) => void,
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }

  write(bytes: Uint8Array): void {
    if (!this.closed) {
      for (const chunk of splitBytes(bytes)) {
        this.sendData(chunk);
      }
    }
  }

  end(): void {
    this.finish(this, true);
  }

  close(reason: StreamEnd): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.onClose.emit(reason);
    this.onData.clear();
    this.onClose.clear();
  }
}

export class PortStreams {
  readonly onDidChange = new Emitter<undefined>();
  private readonly streams = new Map<string, TunnelStream>();
  private readonly unsubscribes: Unsubscribe[] = [];
  private disposed = false;

  constructor(private readonly options: PortStreamsOptions) {
    const map = options.roomDoc.getMap<unknown>(ROOM_MAPS.ports);
    const onPorts = (): void => {
      const shared = readSharedPorts(options.roomDoc);
      for (const stream of [...this.streams.values()]) {
        if (!shared.has(stream.port)) {
          this.finish(stream, true, 'not_shared');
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

  isShared(port: number): boolean {
    return readSharedPorts(this.options.roomDoc).has(port);
  }

  open(port: number): PortStream {
    if (this.disposed) {
      throw new Error('The session ended.');
    }
    if (!this.isShared(port)) {
      throw new Error(`The host is not sharing port ${String(port)}.`);
    }
    const streamId = (this.options.newId ?? (() => randomId()))();
    const { client, roomId, hostUserId } = this.options;
    const stream = new TunnelStream(
      streamId,
      port,
      (chunk) => {
        client.send(
          'port-data',
          roomId,
          encodeFilePayload('port-data', { streamId, data: toBase64(chunk) }),
          hostUserId,
        );
      },
      (ended, tellHost) => {
        this.finish(ended, tellHost, 'done');
      },
    );
    this.streams.set(streamId, stream);
    client.send(
      'port-open',
      roomId,
      encodeFilePayload('port-open', { streamId, port }),
      hostUserId,
    );
    return stream;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    for (const stream of [...this.streams.values()]) {
      this.finish(stream, true, 'ended');
    }
    this.onDidChange.clear();
  }

  private receive(message: ReceivedMessage): void {
    if (message.type === 'port-data') {
      const payload = decodeFilePayload('port-data', message.payload);
      const stream = payload === null ? undefined : this.streams.get(payload.streamId);
      if (payload !== null && stream !== undefined) {
        stream.onData.emit(fromBase64(payload.data));
      }
    } else if (message.type === 'port-close') {
      const payload = decodeFilePayload('port-close', message.payload);
      const stream = payload === null ? undefined : this.streams.get(payload.streamId);
      if (payload !== null && stream !== undefined) {
        this.finish(stream, false, payload.reason);
      }
    }
  }

  private finish(stream: TunnelStream, tellHost: boolean, reason: StreamEnd): void {
    if (stream.isClosed || this.streams.get(stream.streamId) !== stream) {
      return;
    }
    this.streams.delete(stream.streamId);
    if (tellHost) {
      this.options.client.send(
        'port-close',
        this.options.roomId,
        encodeFilePayload('port-close', { streamId: stream.streamId, reason: 'done' }),
        this.options.hostUserId,
      );
    }
    stream.close(reason);
  }
}
