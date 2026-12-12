import { exchangeHttp, TUNNEL_METHODS, tunnelRequestSchema, type PortStreams } from '@coedit/core';
import {
  bridgeRequestSchema,
  MAX_BRIDGE_IN_FLIGHT,
  PORTS_CHANNEL,
  PORTS_CLOSED,
  readySchema,
  type BridgeAnswer,
} from './bridgeProtocol.js';

export type BridgeStreams = Pick<PortStreams, 'isShared' | 'open'>;

function failure(id: number, error: string): BridgeAnswer {
  return { id, ok: false, error };
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

export async function answerBridge(
  streams: BridgeStreams,
  data: unknown,
): Promise<BridgeAnswer | null> {
  const parsed = bridgeRequestSchema.safeParse(data);
  if (!parsed.success) {
    return null;
  }
  const { id, port } = parsed.data;
  const method = parsed.data.method.toUpperCase();
  if (!(TUNNEL_METHODS as readonly string[]).includes(method)) {
    return failure(id, 'CoEdit cannot send that kind of request through the tunnel.');
  }
  if (!streams.isShared(port)) {
    return failure(id, `The host is not sharing port ${String(port)}.`);
  }
  const request = tunnelRequestSchema.safeParse({
    method,
    path: parsed.data.path,
    headers: parsed.data.headers,
    body: parsed.data.body === null ? null : new Uint8Array(parsed.data.body),
  });
  if (!request.success) {
    return failure(id, 'CoEdit could not send that request to the host.');
  }
  try {
    const response = await exchangeHttp(streams.open(port), request.data);
    const ok = response.status >= 200 && response.status <= 599;
    return ok
      ? {
          id,
          ok: true,
          status: response.status,
          statusText: response.statusText.slice(0, 256),
          headers: response.headers.map(([name, value]) => [name, value]),
          body: toArrayBuffer(response.body),
        }
      : failure(id, 'The host’s server sent a response CoEdit could not read.');
  } catch (error) {
    return failure(
      id,
      error instanceof Error ? error.message : 'The host could not reach that port.',
    );
  }
}

export interface BridgeWindow {
  postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void;
  readonly closed: boolean;
}

export interface BridgeHost {
  open(url: string): BridgeWindow | null;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export class PortWindows {
  private readonly channels = new Set<MessagePort>();
  private readonly waiting = new Map<BridgeWindow, number>();
  private readonly listener = (event: MessageEvent): void => {
    this.onMessage(event);
  };

  constructor(
    private readonly streams: BridgeStreams,
    private readonly portsOrigin: string,
    private readonly host: BridgeHost,
  ) {
    host.addEventListener('message', this.listener);
  }

  open(port: number, url: string): boolean {
    if (!this.streams.isShared(port)) {
      return false;
    }
    const opened = this.host.open(url);
    if (opened === null) {
      return false;
    }
    this.waiting.set(opened, port);
    return true;
  }

  dispose(): void {
    this.host.removeEventListener('message', this.listener);
    for (const channel of this.channels) {
      channel.postMessage({ type: PORTS_CLOSED });
      channel.close();
    }
    this.channels.clear();
    this.waiting.clear();
  }

  private onMessage(event: MessageEvent): void {
    if (event.origin !== this.portsOrigin) {
      return;
    }
    const source = [...this.waiting.keys()].find((opened) => opened === event.source);
    const ready = readySchema.safeParse(event.data);
    if (source === undefined || !ready.success || this.waiting.get(source) !== ready.data.port) {
      return;
    }
    this.waiting.delete(source);
    const { port1, port2 } = new MessageChannel();
    this.channels.add(port1);
    let inFlight = 0;
    port1.onmessage = (message: MessageEvent) => {
      const data: unknown = message.data;
      if (inFlight >= MAX_BRIDGE_IN_FLIGHT) {
        const id = bridgeRequestSchema.safeParse(data);
        if (id.success) {
          port1.postMessage(failure(id.data.id, 'Too many requests are waiting. Try again.'));
        }
        return;
      }
      inFlight += 1;
      void answerBridge(this.streams, data)
        .then((answer) => {
          if (answer !== null) {
            port1.postMessage(answer, answer.ok && answer.body !== null ? [answer.body] : []);
          }
        })
        .finally(() => {
          inFlight -= 1;
        });
    };
    source.postMessage({ type: PORTS_CHANNEL, port: ready.data.port }, this.portsOrigin, [port2]);
  }
}
