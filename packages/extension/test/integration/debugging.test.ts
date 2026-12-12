import * as assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GuestDebugRoom,
  HostDebugRoom,
  readManifest,
  readRoomMeta,
  stoppedFrame,
  writeManifestEntry,
  writeRoomMeta,
  type DebugHandler,
  type SharedBreakpoint,
} from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import { childNodes, debugNodes } from '../../src/debug/debugView.js';
import { COMMAND_IDS } from '../../src/ui/commandIds.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  guestDocument,
  hostPeer,
  linkOf,
  type LocalRelay,
  signInPeer,
  startLocalRelay,
  waitFor,
} from './support.js';

const SECRET = 'sk_live_debug_secret_4242';

const APP = [
  'function add(a, b) {',
  '  const total = a + b;',
  '  return total;',
  '}',
  `const token = '${SECRET}';`,
  'const result = add(40, 2);',
  "console.log('result', result, token);",
  'process.stdout.write(token.slice(0, 12));',
  'process.stdout.write(token.slice(12));',
  '',
].join('\n');

let relay: LocalRelay;

before(async () => {
  await initCrypto();
  relay = await startLocalRelay();
});

after(async () => {
  await relay.server.close();
});

afterEach(async () => {
  const api = await coeditApi();
  await vscode.debug.stopDebugging();
  vscode.debug.removeBreakpoints(vscode.debug.breakpoints);
  api.sessions.end();
  api.setApprovals(null);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

describe('debugging together', () => {
  it('lets an allowed guest set a breakpoint, step and read variables, while others only watch', async function () {
    this.timeout(120_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-debug-'));
    writeFileSync(join(root, 'app.js'), APP);
    writeFileSync(join(root, '.env'), `API_TOKEN=${SECRET}\n`);
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const invite = parseInviteLink(linkOf(session));
    assert.ok(invite);

    const join_ = async (name: string) => {
      const identity = await signInPeer(relay, name);
      const peer = await connectPeer(relay, identity, invite.roomId, invite.key, {
        kind: 'invite',
        inviteToken: invite.inviteToken,
      });
      const roomDoc = new Y.Doc();
      peer.registry.register(invite.roomId, roomDoc);
      await peer.registry.whenSynced(invite.roomId);
      const debug = new GuestDebugRoom({
        roomId: invite.roomId,
        roomDoc,
        client: peer.client,
        userId: identity.userId,
        hostUserId: readRoomMeta(roomDoc)?.hostUserId ?? '',
      });
      return { identity, peer, roomDoc, debug };
    };
    const ama = await join_('Ama');
    const kofi = await join_('Kofi');
    const fileId = [...readManifest(ama.roomDoc)].find(([, entry]) => entry.path === 'app.js')?.[0];
    assert.ok(fileId);

    assert.deepEqual(await kofi.debug.request({ kind: 'add-breakpoint', fileId, line: 2 }), {
      ok: false,
      error: 'forbidden',
    });
    session.debug.grant(ama.identity.userId);
    await waitFor(() => ama.debug.canDebug(), 'Ama to be allowed to debug');
    assert.equal(kofi.debug.canDebug(), false);

    assert.deepEqual(await ama.debug.request({ kind: 'add-breakpoint', fileId, line: 2 }), {
      ok: true,
    });
    await waitFor(
      () => vscode.debug.breakpoints.length === 1,
      'the breakpoint to be set on the host',
    );
    await waitFor(
      () => kofi.debug.breakpoints().some((item) => item.fileId === fileId && item.line === 2),
      'everyone to see the shared breakpoint',
    );

    const started = await vscode.debug.startDebugging(undefined, {
      type: 'node',
      request: 'launch',
      name: 'Debug app',
      program: join(root, 'app.js'),
      console: 'internalConsole',
    });
    assert.equal(started, true);
    await waitFor(
      () => stoppedFrame(kofi.debug.state())?.line === 2,
      'the program to stop',
      60_000,
    );
    const stopped = kofi.debug.state();
    assert.equal(stoppedFrame(stopped)?.fileId, fileId);
    assert.match(stopped?.frames[0]?.name ?? '', /add/);
    const local = (state: typeof stopped, name: string) =>
      state?.scopes[0]?.variables.find((variable) => variable.name === name)?.value;
    assert.equal(local(stopped, 'a'), '40');
    assert.equal(local(stopped, 'b'), '2');

    const sessionId = stopped?.sessionId ?? '';
    assert.deepEqual(await kofi.debug.request({ kind: 'step', sessionId, action: 'next' }), {
      ok: false,
      error: 'forbidden',
    });
    assert.equal(stoppedFrame(kofi.debug.state())?.line, 2);

    assert.deepEqual(await ama.debug.request({ kind: 'step', sessionId, action: 'next' }), {
      ok: true,
    });
    await waitFor(() => stoppedFrame(ama.debug.state())?.line === 3, 'the step to land', 30_000);
    assert.equal(local(ama.debug.state(), 'total'), '42');

    assert.deepEqual(await ama.debug.request({ kind: 'step', sessionId, action: 'stepOut' }), {
      ok: true,
    });
    await waitFor(
      () => {
        const state = ama.debug.state();
        return state?.status === 'stopped' && state.frames[0]?.line === 7;
      },
      'stepping out to the caller',
      30_000,
    );
    const outer = ama.debug.state();
    const shown = JSON.stringify(outer?.scopes ?? []);
    assert.equal(shown.includes(SECRET), false);
    assert.equal(shown.includes('token'), true);
    assert.equal(shown.includes('"result","value":"42"'), true);

    assert.deepEqual(await ama.debug.request({ kind: 'remove-breakpoint', fileId, line: 2 }), {
      ok: true,
    });
    await waitFor(() => vscode.debug.breakpoints.length === 0, 'the breakpoint to be removed');
    assert.deepEqual(await ama.debug.request({ kind: 'step', sessionId, action: 'continue' }), {
      ok: true,
    });
    await waitFor(() => ama.debug.backlog().includes('result 42'), 'the program output', 30_000);
    await waitFor(() => ama.debug.state() === null, 'the debug session to end', 30_000);
    assert.equal(ama.debug.backlog().includes(SECRET), false);
    assert.equal(ama.debug.backlog().includes(SECRET.slice(0, 12)), false);
    assert.equal(kofi.debug.backlog().includes('result 42'), true);

    ama.debug.dispose();
    kofi.debug.dispose();
    ama.peer.client.close();
    kofi.peer.client.close();
  });

  it('keeps a VS Code guest breakpoints in step with the host and lets it step from the Debugging view', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const key = generateRoomKey();
    const { peer: host, room, identity } = await hostPeer(relay, 'Headless Host', key);
    const fileId = randomId();
    const roomDoc = new Y.Doc();
    writeRoomMeta(roomDoc, {
      protocolVersion: PROTOCOL_VERSION,
      hostUserId: identity.userId,
      createdAt: Date.now(),
      keepAlive: false,
      scopeKind: 'folder',
    });
    writeManifestEntry(roomDoc, fileId, {
      path: 'app.js',
      kind: 'text',
      size: APP.length,
      readOnly: false,
      protected: false,
    });
    const fileDoc = new Y.Doc();
    fileDoc.getText('content').insert(0, APP);
    host.registry.register(room.roomId, roomDoc);
    host.registry.register(fileId, fileDoc);
    const hostDebug = new HostDebugRoom({
      roomId: room.roomId,
      roomDoc,
      client: host.client,
      userId: identity.userId,
      hostUserId: identity.userId,
    });
    const calls: string[] = [];
    let breakpoints: SharedBreakpoint[] = [];
    const handler: DebugHandler = {
      step: (operation) => {
        calls.push(`step ${operation.action}`);
        return Promise.resolve(null);
      },
      addBreakpoint: (id, line) => {
        calls.push(`add ${String(line)}`);
        breakpoints = [...breakpoints, { fileId: id, line, enabled: true, conditional: false }];
        hostDebug.setBreakpoints(breakpoints);
        return Promise.resolve(null);
      },
      removeBreakpoint: (id, line) => {
        calls.push(`remove ${String(line)}`);
        breakpoints = breakpoints.filter((item) => item.fileId !== id || item.line !== line);
        hostDebug.setBreakpoints(breakpoints);
        return Promise.resolve(null);
      },
    };
    hostDebug.setHandler(handler);

    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    const document = await guestDocument(session);
    await vscode.window.showTextDocument(document);
    const guestId = [...host.client.participants.keys()].find((id) => id !== identity.userId);
    assert.ok(guestId);
    const at = (line: number) =>
      new vscode.SourceBreakpoint(
        new vscode.Location(document.uri, new vscode.Position(line - 1, 0)),
      );

    vscode.debug.addBreakpoints([at(2)]);
    await waitFor(
      () => vscode.debug.breakpoints.length === 0,
      'the guest breakpoint to be taken back without permission',
    );
    assert.equal(calls.length, 0);

    hostDebug.grant(guestId);
    await waitFor(() => session.debug.canDebug(), 'the guest to be allowed to debug');
    vscode.debug.addBreakpoints([at(2)]);
    await waitFor(() => calls.includes('add 2'), 'the host to set the breakpoint');
    await waitFor(() => session.debug.breakpoints().length === 1, 'the shared breakpoint');
    await waitFor(() => vscode.debug.breakpoints.length === 1, 'one breakpoint on the guest');

    breakpoints = [...breakpoints, { fileId, line: 5, enabled: true, conditional: false }];
    hostDebug.setBreakpoints(breakpoints);
    await waitFor(
      () => vscode.debug.breakpoints.length === 2,
      'the host breakpoint to appear for the guest',
    );

    hostDebug.publish({
      sessionId: 'debug1',
      name: 'Debug app',
      type: 'node',
      status: 'stopped',
      reason: 'breakpoint',
      frames: [{ name: 'add', fileId, line: 2, column: 3 }],
      scopes: [
        { name: 'Local', variables: [{ name: 'a', value: '40', type: 'number' }], more: false },
      ],
      hidden: false,
      startedAt: Date.now(),
    });
    hostDebug.output('hello from the host\n');
    await waitFor(() => session.debug.state()?.status === 'stopped', 'the guest to see the stop');
    const nodes = debugNodes(session.debug.state());
    assert.deepEqual(
      nodes.map((node) => node.kind),
      ['status', 'stack', 'scope'],
    );
    const scope = nodes[2];
    assert.ok(scope);
    assert.deepEqual(childNodes(scope), [
      { kind: 'variable', variable: { name: 'a', value: '40', type: 'number' } },
    ]);
    await waitFor(
      () => session.debug.backlog().includes('hello from the host'),
      'the console output',
    );

    await vscode.commands.executeCommand(COMMAND_IDS.debugStepOver);
    await waitFor(() => calls.includes('step next'), 'the step to reach the host');

    vscode.debug.removeBreakpoints(
      vscode.debug.breakpoints.filter(
        (item) => item instanceof vscode.SourceBreakpoint && item.location.range.start.line === 4,
      ),
    );
    await waitFor(() => calls.includes('remove 5'), 'the guest removal to reach the host');
    hostDebug.setBreakpoints([]);
    breakpoints = [];
    await waitFor(
      () => vscode.debug.breakpoints.length === 0,
      'the host removal to reach the guest',
    );
    assert.deepEqual(calls, ['add 2', 'step next', 'remove 5']);

    hostDebug.dispose();
  });
});
