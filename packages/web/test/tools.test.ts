import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  cellIds,
  cellSource,
  ChangesSharer,
  decodeFilePayload,
  encodeFilePayload,
  exchangeHttp,
  HostDebugRoom,
  HostTerminal,
  insertCells,
  NO_OUTPUTS,
  readNotebook,
  readOutputs,
  SecretMasker,
  writeOutputs,
  writeRunCommands,
  writeRunners,
  writeSharedPorts,
  writeTestResults,
  type RunOutputEvent,
  type RunStateEvent,
} from '@coedit/core';
import { generateDeviceKeyPair, type GuestRole } from '@coedit/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { browserFetch, browserSocket } from '../src/browserNet.js';
import { HostRequestError, WebGuest } from '../src/webGuest.js';
import {
  hostRoom,
  startRelay,
  tunnelPorts,
  waitFor,
  type SharedFile,
  type TestHost,
  type TestRelay,
} from './support.js';

let relay: TestRelay;
const cleanups: (() => void)[] = [];

beforeEach(async () => {
  relay = await startRelay();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
  await relay.close();
});

interface Pair {
  readonly room: TestHost;
  readonly wren: WebGuest;
}

async function pair(files: readonly SharedFile[] = [], role: GuestRole = 'editor'): Promise<Pair> {
  const room = await hostRoom(relay, files, role);
  cleanups.push(() => {
    room.close();
  });
  const wren = await WebGuest.join({
    invite: room.invite,
    name: 'Wren',
    keys: generateDeviceKeyPair(),
    fetch: browserFetch,
    connect: browserSocket,
    clientVersion: 'web-test',
  });
  cleanups.push(() => {
    wren.leave();
  });
  return { room, wren };
}

function hostOptions({ room }: Pair) {
  return {
    roomId: room.invite.roomId,
    roomDoc: room.roomDoc,
    client: room.client,
    userId: room.userId,
    hostUserId: room.userId,
  };
}

describe('tools for browser guests', () => {
  it('starts an allowed command, shows its output once and its final state', async () => {
    const { room, wren } = await pair();
    const { roomId } = room.invite;
    const started: string[] = [];
    room.client.onMessage.on((message) => {
      if (message.type !== 'run-start' || message.from !== wren.userId) {
        return;
      }
      const request = decodeFilePayload('run-start', message.payload);
      if (request === null) {
        return;
      }
      started.push(request.commandId);
      const { commandId, requestId } = request;
      const output = encodeFilePayload('run-output', {
        commandId,
        runId: 'run1',
        seq: 1,
        stream: 'stdout',
        chunk: 'all good\n',
      });
      room.client.send('run-output', roomId, output);
      room.client.send('run-output', roomId, output);
      room.client.send(
        'run-state',
        roomId,
        encodeFilePayload('run-state', {
          commandId,
          runId: 'run1',
          requestId,
          state: 'exited',
          exitCode: 0,
          startedBy: wren.userId,
        }),
      );
    });
    writeRunCommands(
      room.roomDoc,
      new Map([
        [
          'npm-test',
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
    await waitFor(() => wren.runner.commands().has('npm-test'), 'the command list');
    expect(wren.runner.canRun()).toBe(false);
    writeRunners(room.roomDoc, new Set([wren.userId]));
    await waitFor(() => wren.runner.canRun(), 'permission to run');
    expect(wren.runner.isAvailable()).toBe(true);

    const outputs: RunOutputEvent[] = [];
    const states: RunStateEvent[] = [];
    wren.runner.onOutput.on((event) => outputs.push(event));
    wren.runner.onState.on((event) => states.push(event));
    wren.runner.start('npm-test');
    await waitFor(() => states.length === 1, 'the run to finish');
    expect(started).toEqual(['npm-test']);
    expect(outputs.map((event) => event.chunk)).toEqual(['all good\n']);
    expect(states[0]).toMatchObject({ state: 'exited', exitCode: 0, requested: true });
  });

  it('types in the shared terminal only once the host allows it', async () => {
    const joined = await pair();
    const { wren } = joined;
    const typed: string[] = [];
    const terminal = new HostTerminal({
      ...hostOptions(joined),
      displayName: 'Hana',
      shellName: 'zsh',
      readMasker: () => Promise.resolve(new SecretMasker([])),
      startShell: (handlers) => ({
        write: (text) => {
          typed.push(text);
          handlers.onOutput(`ran ${text}`);
          return true;
        },
        stop: () => undefined,
      }),
    });
    cleanups.push(() => {
      terminal.dispose();
    });
    await terminal.open();
    await waitFor(() => wren.terminal.state() !== null, 'the shared terminal');
    expect(wren.terminal.canType()).toBe(false);
    wren.terminal.send('rm -rf everything');
    terminal.grant(wren.userId);
    await waitFor(() => wren.terminal.canType(), 'permission to type');
    wren.terminal.send('ls');
    await waitFor(() => wren.terminal.backlog().includes('ran ls'), 'the shell output');
    expect(typed).toEqual(['ls\n']);
    expect(wren.terminal.backlog()).toContain('Wren$ ls');
    terminal.setPaused(true);
    await waitFor(() => !wren.terminal.canType(), 'the pause');
  });

  it('follows a debug session and steps it once allowed', async () => {
    const joined = await pair([{ path: 'app.js', content: 'a\nb\n' }]);
    const { room, wren } = joined;
    const fileId = room.fileIds.get('app.js') ?? '';
    const steps: string[] = [];
    const debug = new HostDebugRoom(hostOptions(joined));
    cleanups.push(() => {
      debug.dispose();
    });
    debug.setHandler({
      step: (operation) => {
        steps.push(operation.action);
        return Promise.resolve(null);
      },
      addBreakpoint: () => Promise.resolve(null),
      removeBreakpoint: () => Promise.resolve(null),
    });
    debug.publish({
      sessionId: 'session1',
      name: 'Launch',
      type: 'node',
      status: 'stopped',
      reason: 'breakpoint',
      frames: [],
      scopes: [],
      hidden: false,
      startedAt: 1,
    });
    debug.setBreakpoints([{ fileId, line: 1, enabled: true, conditional: false }]);
    debug.output('hello from the debugger\n');
    await waitFor(() => wren.debug.backlog().includes('hello from'), 'debug output');
    await waitFor(() => wren.debug.state()?.status === 'stopped', 'the paused session');
    await waitFor(() => wren.debug.breakpoints().length === 1, 'the breakpoint');
    const step = { kind: 'step', sessionId: 'session1', action: 'next' } as const;
    expect(await wren.debug.request(step)).toMatchObject({ ok: false });
    debug.grant(wren.userId);
    await waitFor(() => wren.debug.canDebug(), 'permission to debug');
    expect(await wren.debug.request(step)).toEqual({ ok: true });
    expect(steps).toEqual(['next']);
  });

  it('shows the host’s test results as they change', async () => {
    const { room, wren } = await pair();
    expect(wren.tests.results()).toBeNull();
    const results = { at: 5, reports: 1, passed: 3, failed: 0, skipped: 1, failures: [] };
    writeTestResults(room.roomDoc, results);
    await waitFor(() => wren.tests.results() !== null, 'test results');
    expect(wren.tests.results()).toEqual(results);
  });

  it('reviews the host’s changes after the host agrees, and says when they decline', async () => {
    const { room, wren } = await pair();
    const asked: string[] = [];
    const changes = {
      branch: 'main',
      files: [{ path: 'a.ts', status: 'modified' as const, original: 'old\n', skipped: null }],
    };
    const sharer = new ChangesSharer(room.invite.roomId, room.client, {
      collect: () => Promise.resolve(changes),
      confirm: (name) => {
        asked.push(name);
        return Promise.resolve(asked.length === 1);
      },
    });
    cleanups.push(() => {
      sharer.dispose();
    });
    expect(await wren.requestChanges().result).toEqual(changes);
    await expect(wren.requestChanges().result).rejects.toThrow('chose not to show');
    expect(asked).toEqual(['Wren', 'Wren']);
  });

  it('loads a page from a forwarded port and refuses ports that are not shared', async () => {
    const { room, wren } = await pair();
    const server = createServer((request, response) => {
      response.end(`${request.url ?? ''} from ${request.headers.host ?? ''}`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    tunnelPorts(room);
    expect(() => wren.ports.open(port)).toThrow('not sharing');
    writeSharedPorts(room.roomDoc, new Map([[port, { port, label: 'Site' }]]));
    await waitFor(() => wren.ports.isShared(port), 'the shared port');
    const answer = await exchangeHttp(wren.ports.open(port), {
      method: 'GET',
      path: '/hello?x=1',
      headers: [],
      body: null,
    });
    expect(answer.status).toBe(200);
    expect(new TextDecoder().decode(answer.body)).toBe(`/hello?x=1 from localhost:${String(port)}`);
  });

  it('edits a notebook with the host and runs its cells when allowed', async () => {
    const { room, wren } = await pair([
      {
        path: 'demo.ipynb',
        notebook: {
          info: {},
          cells: [
            {
              id: 'first',
              kind: 'code',
              language: 'python',
              source: 'print(1)',
              metadata: {},
              outputs: NO_OUTPUTS,
            },
          ],
        },
      },
      { path: 'a.txt', content: 'a' },
    ]);
    const fileId = room.fileIds.get('demo.ipynb') ?? '';
    const hostDoc = room.doc('demo.ipynb');
    const doc = await wren.openNotebook(fileId);
    expect(readNotebook(doc).cells.map((cell) => cell.source)).toEqual(['print(1)']);
    const [id = ''] = cellIds(doc);
    cellSource(doc, id)?.insert(8, ' # hi');
    insertCells(
      doc,
      id,
      [{ kind: 'markup', language: 'markdown', source: '# Notes', metadata: {} }],
      () => 'added',
    );
    await waitFor(() => cellIds(hostDoc).length === 2, 'the new cell');
    expect(readNotebook(hostDoc).cells[0]?.source).toBe('print(1) # hi');

    let allowed = false;
    room.client.onMessage.on((message) => {
      const run =
        message.type === 'cell-run' ? decodeFilePayload('cell-run', message.payload) : null;
      if (run === null) {
        return;
      }
      if (allowed) {
        writeOutputs(hostDoc, id, {
          outputs: [{ items: [{ mime: 'text/plain', text: '1' }] }],
          executionOrder: 1,
          success: true,
        });
      }
      room.client.send(
        'fs-result',
        room.invite.roomId,
        encodeFilePayload(
          'fs-result',
          allowed
            ? { requestId: run.requestId, ok: true }
            : { requestId: run.requestId, ok: false, error: 'forbidden' },
        ),
        message.from,
      );
    });
    const refused = await wren.runCells(fileId, [id]).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HostRequestError);
    expect(refused).toMatchObject({ code: 'forbidden' });
    allowed = true;
    await wren.runCells(fileId, [id]);
    await waitFor(() => readOutputs(doc, id).success === true, 'the cell output');
    await expect(wren.openNotebook(room.fileIds.get('a.txt') ?? '')).rejects.toThrow(
      'cannot be opened',
    );
  });

  it('keeps a viewer’s notebook edits off the host', async () => {
    const { room, wren } = await pair(
      [
        {
          path: 'demo.ipynb',
          notebook: {
            info: {},
            cells: [
              {
                id: 'first',
                kind: 'code',
                language: 'python',
                source: 'x = 1',
                metadata: {},
                outputs: NO_OUTPUTS,
              },
            ],
          },
        },
        { path: 'after.txt', content: '' },
      ],
      'viewer',
    );
    const doc = await wren.openNotebook(room.fileIds.get('demo.ipynb') ?? '');
    expect(wren.canEdit).toBe(false);
    const [id = ''] = cellIds(doc);
    cellSource(doc, id)?.insert(0, 'broken ');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(readNotebook(room.doc('demo.ipynb')).cells[0]?.source).toBe('x = 1');
  });
});
