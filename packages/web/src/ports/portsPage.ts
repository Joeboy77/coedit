import {
  bridgeAnswerSchema,
  bridgeRequestSchema,
  BRIDGE_TIMEOUT_MS,
  channelSchema,
  closedSchema,
  PORTS_PAGE,
  PORTS_READY,
  PORTS_WORKER,
  portParameter,
  prefixedPath,
  windowParameter,
  type BridgeAnswer,
} from './bridgeProtocol.js';

const WINDOW_LOCK = 'coedit-ports-window';
const DISCONNECTED =
  'This window is not connected to CoEdit any more. Open the port again from CoEdit.';

function show(text: string): void {
  const note = document.getElementById('note');
  if (note !== null) {
    note.textContent = text;
  }
}

function startFrame(port: number, windowId: string): void {
  const frame = document.createElement('iframe');
  frame.title = `Port ${String(port)} on the host’s computer`;
  frame.src = prefixedPath(windowId, '/', '');
  document.getElementById('note')?.remove();
  document.body.append(frame);
  document.title = `Port ${String(port)} · CoEdit`;
}

async function clearOldStorage(): Promise<void> {
  const { held } = await navigator.locks.query();
  if (held?.some((lock) => lock.name === WINDOW_LOCK) !== true) {
    localStorage.clear();
    for (const name of await caches.keys()) {
      await caches.delete(name);
    }
    for (const { name } of await indexedDB.databases()) {
      if (name !== undefined) {
        indexedDB.deleteDatabase(name);
      }
    }
  }
  void navigator.locks.request(
    WINDOW_LOCK,
    { mode: 'shared' },
    () => new Promise<never>(() => undefined),
  );
}

async function start(): Promise<void> {
  const port = portParameter(location.search);
  const windowId = windowParameter(location.search);
  const opener = window.opener as Window | null;
  if (port === null || windowId === null || opener === null) {
    if (location.search.length > 0) {
      location.replace(PORTS_PAGE);
      return;
    }
    show('Open forwarded ports from the Ports tab of a CoEdit session in your browser.');
    return;
  }
  if (!('serviceWorker' in navigator)) {
    show(
      'This browser cannot open forwarded ports. Try a current version of Chrome, Edge, Firefox or Safari.',
    );
    return;
  }
  await clearOldStorage();
  await navigator.serviceWorker.register(PORTS_WORKER, { scope: '/' });
  await navigator.serviceWorker.ready;
  const pending = new Map<number, { readonly reply: MessagePort; readonly original: number }>();
  let nextId = 0;
  let channel: MessagePort | null = null;
  let ended = false;
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
    const reply = event.ports[0];
    const request = bridgeRequestSchema.safeParse(event.data);
    if (reply === undefined || !request.success) {
      return;
    }
    if (channel === null || request.data.port !== port) {
      const refused: BridgeAnswer = {
        id: request.data.id,
        ok: false,
        error: DISCONNECTED,
      };
      reply.postMessage(refused);
      return;
    }
    nextId += 1;
    const id = nextId;
    pending.set(id, { reply, original: request.data.id });
    setTimeout(() => {
      if (pending.delete(id)) {
        reply.postMessage({ id: request.data.id, ok: false, error: 'CoEdit did not answer.' });
      }
    }, BRIDGE_TIMEOUT_MS);
    const forwarded = { ...request.data, id };
    channel.postMessage(forwarded, forwarded.body === null ? [] : [forwarded.body]);
  });
  navigator.serviceWorker.startMessages();
  window.addEventListener('message', (event: MessageEvent) => {
    const offered = channelSchema.safeParse(event.data);
    const received = event.ports[0];
    if (
      ended ||
      channel !== null ||
      event.source !== opener ||
      received === undefined ||
      !offered.success ||
      offered.data.port !== port
    ) {
      return;
    }
    channel = received;
    window.opener = null;
    channel.onmessage = (message: MessageEvent) => {
      if (closedSchema.safeParse(message.data).success) {
        channel = null;
        ended = true;
        for (const { reply, original } of pending.values()) {
          reply.postMessage({ id: original, ok: false, error: DISCONNECTED });
        }
        pending.clear();
        return;
      }
      const answer = bridgeAnswerSchema.safeParse(message.data);
      const waiting = answer.success ? pending.get(answer.data.id) : undefined;
      if (!answer.success || waiting === undefined) {
        return;
      }
      pending.delete(answer.data.id);
      const forwarded = { ...answer.data, id: waiting.original };
      waiting.reply.postMessage(
        forwarded,
        forwarded.ok && forwarded.body !== null ? [forwarded.body] : [],
      );
    };
    startFrame(port, windowId);
  });
  show('Connecting to CoEdit…');
  opener.postMessage({ type: PORTS_READY, port }, '*');
}

void start().catch(() => {
  show('This window could not connect to CoEdit. Open the port again from CoEdit.');
});
