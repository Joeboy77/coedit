import {
  bridgeAnswerSchema,
  BRIDGE_TIMEOUT_MS,
  isPortsFile,
  MAX_BRIDGE_BODY_BYTES,
  PORTS_FETCH,
  PORTS_PAGE,
  portParameter,
  prefixedPath,
  tunnelPath,
  windowFromPath,
  windowParameter,
  type BridgeAnswer,
  type BridgeRequest,
} from './bridgeProtocol.js';

interface WorkerClient {
  readonly id: string;
  readonly url: string;
  postMessage(message: unknown, transfer: Transferable[]): void;
}

interface WorkerClients {
  get(id: string): Promise<WorkerClient | undefined>;
  matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<WorkerClient[]>;
  claim(): Promise<void>;
}

interface FetchEvent extends Event {
  readonly request: Request;
  readonly clientId: string;
  respondWith(response: Promise<Response>): void;
}

interface LifecycleEvent extends Event {
  waitUntil(work: Promise<unknown>): void;
}

interface WorkerScope {
  readonly location: Location;
  readonly clients: WorkerClients;
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install' | 'activate', listener: (event: LifecycleEvent) => void): void;
  addEventListener(type: 'fetch', listener: (event: FetchEvent) => void): void;
}

const worker = globalThis as unknown as WorkerScope;
let requestId = 0;

function plain(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function windowOf(event: FetchEvent, url: URL): Promise<string | null> {
  const direct = windowFromPath(url.pathname);
  if (direct !== null) {
    return direct;
  }
  const client = event.clientId.length > 0 ? await worker.clients.get(event.clientId) : undefined;
  const fromClient = client === undefined ? null : windowFromPath(new URL(client.url).pathname);
  if (fromClient !== null || event.request.referrer.length === 0) {
    return fromClient;
  }
  const referrer = new URL(event.request.referrer);
  return referrer.origin === worker.location.origin ? windowFromPath(referrer.pathname) : null;
}

interface PortPage {
  readonly client: WorkerClient;
  readonly port: number;
}

async function pageOf(windowId: string): Promise<PortPage | null> {
  const windows = await worker.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of windows) {
    const url = new URL(client.url);
    const port = portParameter(url.search);
    if (url.pathname === PORTS_PAGE && port !== null && windowParameter(url.search) === windowId) {
      return { client, port };
    }
  }
  return null;
}

function ask(client: WorkerClient, request: BridgeRequest): Promise<BridgeAnswer> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => {
      port1.close();
      resolve({ id: request.id, ok: false, error: 'CoEdit did not answer in time.' });
    }, BRIDGE_TIMEOUT_MS);
    port1.onmessage = (message: MessageEvent) => {
      clearTimeout(timer);
      port1.close();
      const answer = bridgeAnswerSchema.safeParse(message.data);
      resolve(
        answer.success
          ? answer.data
          : { id: request.id, ok: false, error: 'CoEdit sent an answer this page could not read.' },
      );
    };
    client.postMessage(request, request.body === null ? [port2] : [port2, request.body]);
  });
}

function responseOf(answer: BridgeAnswer): Response {
  if (!answer.ok) {
    return plain(502, answer.error);
  }
  const headers = new Headers();
  for (const [name, value] of answer.headers) {
    if (name.toLowerCase() === 'x-frame-options') {
      continue;
    }
    try {
      headers.append(name, value);
    } catch {
      continue;
    }
  }
  const empty = answer.status === 204 || answer.status === 205 || answer.status === 304;
  return new Response(empty ? null : answer.body, {
    status: answer.status,
    statusText: answer.statusText.replace(/[^\t\x20-\x7e]/g, ''),
    headers,
  });
}

async function handle(event: FetchEvent, url: URL): Promise<Response> {
  const windowId = await windowOf(event, url);
  if (windowId === null) {
    return plain(404, 'CoEdit could not tell which forwarded port this request is for.');
  }
  if (event.request.mode === 'navigate' && windowFromPath(url.pathname) === null) {
    return Response.redirect(prefixedPath(windowId, url.pathname, url.search), 302);
  }
  const page = await pageOf(windowId);
  if (page === null) {
    return plain(502, 'This port is not connected to CoEdit. Open it again from CoEdit.');
  }
  const method = event.request.method.toUpperCase();
  const body = method === 'GET' || method === 'HEAD' ? null : await event.request.arrayBuffer();
  if (body !== null && body.byteLength > MAX_BRIDGE_BODY_BYTES) {
    return plain(413, 'The request is too large to send through CoEdit.');
  }
  requestId += 1;
  const answer = await ask(page.client, {
    type: PORTS_FETCH,
    id: requestId,
    port: page.port,
    method,
    path: tunnelPath(url.pathname, url.search),
    headers: [...event.request.headers.entries()].slice(0, 100),
    body,
  });
  return responseOf(answer);
}

worker.addEventListener('install', (event) => {
  event.waitUntil(worker.skipWaiting());
});

worker.addEventListener('activate', (event) => {
  event.waitUntil(worker.clients.claim());
});

worker.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== worker.location.origin || isPortsFile(url.pathname)) {
    return;
  }
  event.respondWith(
    handle(event, url).catch(() => plain(502, 'CoEdit could not reach the host’s port.')),
  );
});
