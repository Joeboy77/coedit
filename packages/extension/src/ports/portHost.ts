import { connect as connectSocket, type Socket } from 'node:net';
import {
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  fromBase64,
  MAX_SHARED_PORTS,
  PORT_CHUNK_BYTES,
  readSharedPorts,
  ROOM_MAPS,
  toBase64,
  writeSharedPorts,
  type PortCloseReason,
  type ReceivedMessage,
  type RoomClient,
  type SharedPort,
  type Unsubscribe,
} from '@coedit/core';
import type * as Y from 'yjs';

export const MAX_STREAMS_PER_GUEST = 64;

export type PortClient = Pick<RoomClient, 'send' | 'onMessage' | 'roleOf' | 'onParticipantLeft'>;

export interface PortHostOptions {
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly client: PortClient;
  readonly connect?: (port: number) => Socket;
}

interface HostStream {
  readonly guest: string;
  readonly port: number;
  readonly socket: Socket;
  closed: boolean;
}

export function splitBytes(bytes: Uint8Array, size = PORT_CHUNK_BYTES): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    chunks.push(bytes.subarray(offset, offset + size));
  }
  return chunks;
}

export class PortHost {
  readonly onDidChange = new Emitter<undefined>();
  private readonly ports = new Map<number, SharedPort>();
  private readonly streams = new Map<string, HostStream>();
  private readonly unsubscribes: Unsubscribe[] = [];
  private disposed = false;

  constructor(private readonly options: PortHostOptions) {
    const map = options.roomDoc.getMap<unknown>(ROOM_MAPS.ports);
    const onForeignChange = (_event: Y.YMapEvent<unknown>, transaction: Y.Transaction): void => {
      if (!transaction.local) {
        writeSharedPorts(options.roomDoc, this.ports);
      }
    };
    map.observe(onForeignChange);
    for (const [port, shared] of readSharedPorts(options.roomDoc)) {
      this.ports.set(port, shared);
    }
    this.unsubscribes.push(
      () => {
        map.unobserve(onForeignChange);
      },
      options.client.onMessage.on((message) => {
        if (message.docId === options.roomId && !this.disposed) {
          this.receive(message);
        }
      }),
      options.client.onParticipantLeft.on((userId) => {
        this.closeWhere((stream) => stream.guest === userId, null);
      }),
    );
  }

  shared(): SharedPort[] {
    return [...this.ports.values()].sort((left, right) => left.port - right.port);
  }

  get openStreams(): number {
    return this.streams.size;
  }

  share(port: number, label: string): void {
    if (this.disposed) {
      return;
    }
    if (!this.ports.has(port) && this.ports.size >= MAX_SHARED_PORTS) {
      throw new Error(`You can share at most ${String(MAX_SHARED_PORTS)} ports.`);
    }
    this.ports.set(port, { port, label: label.trim().slice(0, 80) });
    writeSharedPorts(this.options.roomDoc, this.ports);
    this.onDidChange.emit(undefined);
  }

  unshare(port: number): void {
    if (!this.ports.delete(port)) {
      return;
    }
    writeSharedPorts(this.options.roomDoc, this.ports);
    this.closeWhere((stream) => stream.port === port, 'not_shared');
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
    this.closeWhere(() => true, null);
    this.onDidChange.clear();
  }

  private receive(message: ReceivedMessage): void {
    if (message.type === 'port-open') {
      const payload = decodeFilePayload('port-open', message.payload);
      if (payload !== null) {
        this.open(message.from, payload.streamId, payload.port);
      }
    } else if (message.type === 'port-data') {
      const payload = decodeFilePayload('port-data', message.payload);
      const stream = payload === null ? undefined : this.streams.get(payload.streamId);
      if (payload !== null && stream?.guest === message.from && !stream.closed) {
        stream.socket.write(fromBase64(payload.data));
      }
    } else if (message.type === 'port-close') {
      const payload = decodeFilePayload('port-close', message.payload);
      const stream = payload === null ? undefined : this.streams.get(payload.streamId);
      if (payload !== null && stream?.guest === message.from) {
        this.finish(payload.streamId, null);
      }
    }
  }

  private open(guest: string, streamId: string, port: number): void {
    const role = this.options.client.roleOf(guest);
    if (role === null || role === 'host' || this.streams.has(streamId)) {
      return;
    }
    if (!this.ports.has(port)) {
      this.sendClose(guest, streamId, 'not_shared');
      return;
    }
    const open = [...this.streams.values()].filter((stream) => stream.guest === guest).length;
    if (open >= MAX_STREAMS_PER_GUEST) {
      this.sendClose(guest, streamId, 'too_many');
      return;
    }
    const socket = (this.options.connect ?? ((target) => connectSocket(target, '127.0.0.1')))(port);
    const stream: HostStream = { guest, port, socket, closed: false };
    this.streams.set(streamId, stream);
    let connected = false;
    socket.on('connect', () => {
      connected = true;
    });
    socket.on('data', (data: Buffer) => {
      for (const chunk of splitBytes(data)) {
        this.options.client.send(
          'port-data',
          this.options.roomId,
          encodeFilePayload('port-data', { streamId, data: toBase64(chunk) }),
          guest,
        );
      }
    });
    socket.on('error', () => {
      this.finish(streamId, connected ? 'failed' : 'refused');
    });
    socket.on('close', () => {
      this.finish(streamId, 'done');
    });
  }

  private finish(streamId: string, reason: PortCloseReason | null): void {
    const stream = this.streams.get(streamId);
    if (stream === undefined || stream.closed) {
      return;
    }
    stream.closed = true;
    this.streams.delete(streamId);
    stream.socket.destroy();
    if (reason !== null) {
      this.sendClose(stream.guest, streamId, reason);
    }
  }

  private closeWhere(
    matches: (stream: HostStream) => boolean,
    reason: PortCloseReason | null,
  ): void {
    for (const [streamId, stream] of [...this.streams]) {
      if (matches(stream)) {
        this.finish(streamId, reason);
      }
    }
  }

  private sendClose(guest: string, streamId: string, reason: PortCloseReason): void {
    this.options.client.send(
      'port-close',
      this.options.roomId,
      encodeFilePayload('port-close', { streamId, reason }),
      guest,
    );
  }
}
