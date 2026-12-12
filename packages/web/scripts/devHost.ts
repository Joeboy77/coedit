import { readFile, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { extname } from 'node:path';
import {
  ChangesSharer,
  decodeFilePayload,
  encodeFilePayload,
  fromBase64,
  HostDebugRoom,
  HostTerminal,
  NO_OUTPUTS,
  SecretMasker,
  writeOutputs,
  writeRunCommands,
  writeRunners,
  writeSharedPorts,
  writeTestResults,
} from '@coedit/core';
import { encodeRoomKey } from '@coedit/protocol';
import { createLogger } from '@coedit/server/logger';
import { createRelayServer } from '@coedit/server/relayServer';
import { answerFiles, hostRoom, lockLines, shareHistory, tunnelPorts } from '../test/support.js';

const PORT = 8787;
const PORTS_PORT = 8788;
const APP_PORT = 8789;
const linkFile = process.argv[2] ?? 'link.txt';
const serverUrl = `http://127.0.0.1:${String(PORT)}`;

async function serve(port: number, listener: RequestListener): Promise<void> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
}

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

await serve(PORTS_PORT, (request, response) => {
  const name = new URL(request.url ?? '/', serverUrl).pathname.slice(1);
  const type = TYPES[extname(name)];
  if (type === undefined || name.includes('/')) {
    response.writeHead(404).end();
    return;
  }
  readFile(new URL(`../dist/ports/${name}`, import.meta.url)).then(
    (body) => response.writeHead(200, { 'content-type': type }).end(body),
    () => response.writeHead(404).end(),
  );
});

await serve(APP_PORT, (request, response) => {
  if (request.url === '/style.css') {
    response.writeHead(200, { 'content-type': 'text/css' }).end('h1 { color: rgb(0, 128, 0); }');
    return;
  }
  if (request.url === '/api') {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(
          JSON.stringify({ method: request.method, body: Buffer.concat(chunks).toString('utf8') }),
        );
    });
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY' }).end(
    `<!DOCTYPE html><title>App</title><link rel="stylesheet" href="/style.css">
<h1>Hello from ${request.url ?? ''}</h1><a href="/second">Second</a><p id="api">waiting</p>
<script>
fetch('/api', { method: 'POST', body: 'ping' }).then((r) => r.text()).then((t) => {
  document.getElementById('api').textContent = t;
});
</script>`,
  );
});

const server = await createRelayServer(
  {
    maxParticipants: 10,
    maxMessageBytes: 4_194_304,
    publicUrl: serverUrl,
    trustProxy: false,
    extensionId: 'test.coedit',
    maxRooms: 20,
    webClientDir: new URL('../dist', import.meta.url).pathname,
    portsOrigin: `http://localhost:${String(PORTS_PORT)}`,
  },
  createLogger(() => undefined),
);
await new Promise<void>((resolve) => server.http.listen(PORT, '127.0.0.1', resolve));

const room = await hostRoom({ serverUrl, server, close: () => server.close() }, [
  {
    path: 'src/app.ts',
    content: 'export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n',
  },
  { path: 'README.md', content: '# Demo\n\nShared from a headless host.\n' },
  { path: 'logo.png', entry: { kind: 'binary' } },
  { path: '.env', entry: { protected: true } },
  {
    path: 'demo.ipynb',
    notebook: {
      info: {},
      cells: [
        {
          id: 'intro',
          kind: 'markup',
          language: 'markdown',
          source: '# Notebook',
          metadata: {},
          outputs: NO_OUTPUTS,
        },
        {
          id: 'code',
          kind: 'code',
          language: 'python',
          source: 'print("hi")',
          metadata: {},
          outputs: NO_OUTPUTS,
        },
      ],
    },
  },
]);
const { client, roomDoc, userId } = room;
const { roomId } = room.invite;
const appFile = room.fileIds.get('src/app.ts') ?? '';
const shared = { roomId, roomDoc, client, userId, hostUserId: userId };

tunnelPorts(room);
answerFiles(
  room,
  new Map([
    [
      'logo.png',
      fromBase64(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      ),
    ],
  ]),
);
lockLines(room);
shareHistory(room, 'src/app.ts', () => true);
writeSharedPorts(roomDoc, new Map([[APP_PORT, { port: APP_PORT, label: 'Demo app' }]]));
writeRunCommands(
  roomDoc,
  new Map([
    [
      'test',
      {
        label: 'test',
        command: 'vitest run',
        cwd: '',
        source: 'npm',
        state: 'idle',
        startedBy: null,
      },
    ],
  ]),
);
writeTestResults(roomDoc, {
  at: Date.now(),
  reports: 1,
  passed: 3,
  failed: 1,
  skipped: 0,
  failures: [
    {
      name: 'greets',
      suite: 'greet',
      message: 'expected Hello, Ama to be Hi, Ama',
      fileId: appFile,
      line: 1,
    },
  ],
});

const terminal = new HostTerminal({
  ...shared,
  displayName: 'Hana',
  shellName: 'zsh',
  readMasker: () => Promise.resolve(new SecretMasker([])),
  startShell: (handlers) => ({
    write: (text) => {
      handlers.onOutput(`you typed ${text}`);
      return true;
    },
    stop: () => undefined,
  }),
});
await terminal.open();

const debug = new HostDebugRoom(shared);
debug.setHandler({
  step: () => Promise.resolve(null),
  addBreakpoint: () => Promise.resolve(null),
  removeBreakpoint: () => Promise.resolve(null),
});
debug.publish({
  sessionId: 'session1',
  name: 'Launch app',
  type: 'node',
  status: 'stopped',
  reason: 'breakpoint',
  frames: [{ name: 'greet', fileId: appFile, line: 1, column: 2 }],
  scopes: [
    { name: 'Local', variables: [{ name: 'name', value: "'Ama'", type: 'string' }], more: false },
  ],
  hidden: false,
  startedAt: Date.now(),
});
debug.setBreakpoints([{ fileId: appFile, line: 1, enabled: true, conditional: false }]);

new ChangesSharer(roomId, client, {
  confirm: () => Promise.resolve(true),
  collect: () =>
    Promise.resolve({
      branch: 'main',
      files: [
        {
          path: 'src/app.ts',
          status: 'modified',
          original: 'export function greet(): string {\n  return "Hello";\n}\n',
          skipped: null,
        },
      ],
    }),
});

client.onParticipantJoined.on((joined) => {
  writeRunners(roomDoc, new Set([joined]));
  terminal.grant(joined);
  debug.grant(joined);
});
client.onMessage.on((message) => {
  if (message.type === 'cell-run') {
    const run = decodeFilePayload('cell-run', message.payload);
    if (run !== null) {
      for (const id of run.cellIds) {
        writeOutputs(room.doc('demo.ipynb'), id, {
          outputs: [{ items: [{ mime: 'text/plain', text: 'hi' }] }],
          executionOrder: 1,
          success: true,
        });
      }
      client.send(
        'fs-result',
        roomId,
        encodeFilePayload('fs-result', { requestId: run.requestId, ok: true }),
        message.from,
      );
    }
  } else if (message.type === 'run-start') {
    const run = decodeFilePayload('run-start', message.payload);
    if (run !== null) {
      const { commandId, requestId } = run;
      client.send(
        'run-output',
        roomId,
        encodeFilePayload('run-output', {
          commandId,
          runId: requestId,
          seq: 1,
          stream: 'stdout',
          chunk: '3 tests passed\n',
        }),
      );
      client.send(
        'run-state',
        roomId,
        encodeFilePayload('run-state', {
          commandId,
          runId: requestId,
          requestId,
          state: 'exited',
          exitCode: 0,
          startedBy: message.from,
        }),
      );
    }
  }
});

await writeFile(
  linkFile,
  `${serverUrl}/w/${roomId}?i=${room.invite.inviteToken}#k=${encodeRoomKey(room.invite.key)}`,
);
setInterval(() => {
  void writeFile(`${linkFile}.app`, room.text('src/app.ts').toJSON());
}, 300);
