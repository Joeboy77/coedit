import { Emitter, TunnelError, type PortStream, type StreamEnd } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import {
  bridgeAnswerSchema,
  isPortsFile,
  PORTS_CLOSED,
  PORTS_FETCH,
  PORTS_READY,
  portParameter,
  portsOriginFrom,
  prefixedPath,
  tunnelPath,
  windowFromPath,
  windowParameter,
  type BridgeAnswer,
} from '../src/ports/bridgeProtocol.js';
import {
  answerBridge,
  PortWindows,
  type BridgeStreams,
  type BridgeWindow,
} from '../src/ports/portBridge.js';
import { portPageUrl } from '../src/tools/toolText.js';

const WINDOW = 'abcdefghijklmnopqrstuv';
const ORIGIN = 'https://ports.example.com';

function streamsAnswering(reply: string, shared = 3000) {
  const sent: string[] = [];
  const streams: BridgeStreams = {
    isShared: (port) => port === shared,
    open: (port): PortStream => {
      const onData = new Emitter<Uint8Array>();
      const onClose = new Emitter<StreamEnd>();
      return {
        streamId: 'stream',
        port,
        onData,
        onClose,
        write: (bytes) => {
          sent.push(new TextDecoder().decode(bytes));
          setTimeout(() => {
            onData.emit(new TextEncoder().encode(reply));
            onClose.emit('done');
          }, 0);
        },
        end: () => undefined,
      };
    },
  };
  return { streams, sent };
}

function request(changes: Record<string, unknown> = {}) {
  return {
    type: PORTS_FETCH,
    id: 7,
    port: 3000,
    method: 'get',
    path: '/a?b=1',
    headers: [['accept', 'text/html']],
    body: null,
    ...changes,
  };
}

describe('ports addresses', () => {
  it('reads the window and the path to ask the host for', () => {
    const root = prefixedPath(WINDOW, '/', '');
    expect(windowFromPath(root)).toBe(WINDOW);
    expect(windowFromPath('/p/3000/')).toBeNull();
    expect(windowFromPath('/style.css')).toBeNull();
    expect(tunnelPath(root, '')).toBe('/');
    expect(tunnelPath(`/p/${WINDOW}`, '?q=1')).toBe('/?q=1');
    expect(tunnelPath(`/p/${WINDOW}/a/b`, '')).toBe('/a/b');
    expect(tunnelPath('/style.css', '?v=2')).toBe('/style.css?v=2');
    const url = new URL(portPageUrl(ORIGIN, 3000, WINDOW));
    expect(isPortsFile(url.pathname)).toBe(true);
    expect(isPortsFile('/index.js')).toBe(false);
    expect(portParameter(url.search)).toBe(3000);
    expect(windowParameter(url.search)).toBe(WINDOW);
    expect(portParameter('?port=70000')).toBeNull();
    expect(portParameter('?port=1e3')).toBeNull();
    expect(windowParameter('?window=short')).toBeNull();
  });

  it('uses only a secure ports origin', () => {
    expect(portsOriginFrom('https://ports.example.com/x')).toBe(ORIGIN);
    expect(portsOriginFrom('http://localhost:4000')).toBe('http://localhost:4000');
    expect(portsOriginFrom('http://ports.example.com')).toBeNull();
    expect(portsOriginFrom('__COEDIT_PORTS_ORIGIN__')).toBeNull();
    expect(portsOriginFrom('')).toBeNull();
    expect(portsOriginFrom(undefined)).toBeNull();
  });
});

describe('answerBridge', () => {
  it('sends the request through the tunnel and returns the response', async () => {
    const { streams, sent } = streamsAnswering(
      'HTTP/1.1 201 Created\r\ncontent-type: text/plain\r\ncontent-length: 2\r\n\r\nok',
    );
    const answer = await answerBridge(streams, request());
    expect(bridgeAnswerSchema.safeParse(answer).success).toBe(true);
    expect(answer).toMatchObject({ id: 7, ok: true, status: 201, statusText: 'Created' });
    expect(answer?.ok === true && new TextDecoder().decode(answer.body ?? undefined)).toBe('ok');
    expect(sent.join('')).toContain('GET /a?b=1 HTTP/1.1');
  });

  it('refuses unshared ports, unknown methods and messages it does not know', async () => {
    const { streams, sent } = streamsAnswering('');
    expect(await answerBridge(streams, { type: 'other' })).toBeNull();
    expect(await answerBridge(streams, request({ port: 0 }))).toBeNull();
    expect(await answerBridge(streams, request({ port: 22 }))).toMatchObject({
      ok: false,
      error: 'The host is not sharing port 22.',
    });
    expect(await answerBridge(streams, request({ method: 'CONNECT' }))).toMatchObject({
      ok: false,
    });
    expect(await answerBridge(streams, request({ path: '/a\r\nx: y' }))).toMatchObject({
      ok: false,
    });
    expect(sent).toEqual([]);
  });

  it('explains a response it cannot read', async () => {
    const { streams } = streamsAnswering('not http');
    const answer = await answerBridge(streams, request());
    expect(answer).toMatchObject({ ok: false });
    const failing: BridgeStreams = {
      isShared: () => true,
      open: () => {
        throw new TunnelError('refused');
      },
    };
    expect(await answerBridge(failing, request())).toMatchObject({ ok: false });
  });
});

class FakeWindow implements BridgeWindow {
  readonly closed = false;
  readonly received: { message: unknown; origin: string; ports: MessagePort[] }[] = [];

  postMessage(message: unknown, origin: string, transfer: Transferable[] = []): void {
    this.received.push({ message, origin, ports: transfer as MessagePort[] });
  }
}

describe('PortWindows', () => {
  function setup(popup: FakeWindow | null = new FakeWindow()) {
    const { streams } = streamsAnswering('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nhi');
    const listeners = new Set<(event: MessageEvent) => void>();
    const opened: string[] = [];
    const windows = new PortWindows(streams, ORIGIN, {
      open: (url) => {
        opened.push(url);
        return popup;
      },
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
    });
    const deliver = (source: unknown, origin: string, data: unknown): void => {
      for (const listener of listeners) {
        listener({ source, origin, data } as MessageEvent);
      }
    };
    return { windows, opened, deliver, listeners };
  }

  it('gives the private channel only to the window it opened, on the ports origin', async () => {
    const popup = new FakeWindow();
    const { windows, deliver, listeners } = setup(popup);
    expect(windows.open(3000, `${ORIGIN}/x`)).toBe(true);
    const ready = { type: PORTS_READY, port: 3000 };
    deliver(popup, 'https://evil.example.com', ready);
    deliver(new FakeWindow(), ORIGIN, ready);
    deliver(popup, ORIGIN, { type: PORTS_READY, port: 3001 });
    expect(popup.received).toEqual([]);
    deliver(popup, ORIGIN, ready);
    deliver(popup, ORIGIN, ready);
    expect(popup.received).toHaveLength(1);
    expect(popup.received[0]?.origin).toBe(ORIGIN);
    const port = popup.received[0]?.ports[0];
    const answer = await new Promise<BridgeAnswer>((resolve) => {
      if (port !== undefined) {
        port.onmessage = (event: MessageEvent<BridgeAnswer>) => {
          resolve(event.data);
        };
        port.postMessage(request({ body: null }));
      }
    });
    expect(answer).toMatchObject({ id: 7, ok: true, status: 200 });
    const closed = new Promise<unknown>((resolve) => {
      if (port !== undefined) {
        port.onmessage = (event: MessageEvent<unknown>) => {
          resolve(event.data);
        };
      }
    });
    windows.dispose();
    expect(await closed).toEqual({ type: PORTS_CLOSED });
    port?.close();
    expect(listeners.size).toBe(0);
  });

  it('reports a blocked pop-up and never opens a port that is not shared', () => {
    const blocked = setup(null);
    expect(blocked.windows.open(3000, `${ORIGIN}/x`)).toBe(false);
    blocked.windows.dispose();
    const { windows, opened } = setup();
    expect(windows.open(22, `${ORIGIN}/x`)).toBe(false);
    expect(opened).toEqual([]);
    windows.dispose();
  });
});
