import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { maskFor, readRoomMeta } from '@coedit/core';
import { initCrypto } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { GuestRunner } from '../../src/run/guestRunner.js';
import type { RunStateEvent } from '../../src/run/runService.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  linkOf,
  type LocalRelay,
  signInPeer,
  startLocalRelay,
  waitFor,
} from './support.js';

const SECRET = 'sk_live_coedit_run_7f3a91c2';
const RUN_TIMEOUT_MS = 60_000;

const APP = [
  "const fs = require('fs');",
  'const env = {};',
  "for (const line of fs.readFileSync('.env', 'utf8').split(/\\r?\\n/)) {",
  "  const at = line.indexOf('=');",
  '  if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);',
  '}',
  "console.log('Listening with key ' + env.API_KEY);",
  "console.error('url https://api.example.com/?token=' + encodeURIComponent(env.API_KEY));",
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
  api.sessions.end();
  api.setApprovals(null);
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'coedit-run-'));
  const write = (path: string, content: string): void => {
    const target = join(root, ...path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  write(
    'package.json',
    JSON.stringify({ name: 'run-demo', private: true, scripts: { start: 'node app.js' } }),
  );
  write('app.js', APP);
  write('.env', `API_KEY=${SECRET}\n`);
  return root;
}

describe('shared run commands', () => {
  it('runs npm start for a guest with the host .env and masks the secret it prints', async function () {
    this.timeout(RUN_TIMEOUT_MS * 2);
    const api = await coeditApi();
    const approvals = answerJoinsWith({ accept: true, role: 'editor' }, false, true, 'always');
    api.setApprovals(approvals);
    const host = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(project())),
      relay.serverUrl,
    );
    const invite = parseInviteLink(linkOf(host));
    assert.ok(invite);
    const identity = await signInPeer(relay, 'Kofi');
    const guest = await connectPeer(relay, identity, invite.roomId, invite.key, {
      kind: 'invite',
      inviteToken: invite.inviteToken,
    });
    const roomDoc = new Y.Doc();
    guest.registry.register(invite.roomId, roomDoc);
    await guest.registry.whenSynced(invite.roomId);
    const meta = readRoomMeta(roomDoc);
    assert.ok(meta);
    const runner = new GuestRunner({
      roomId: invite.roomId,
      roomDoc,
      client: guest.client,
      userId: identity.userId,
      hostUserId: meta.hostUserId,
    });
    const states: RunStateEvent[] = [];
    let output = '';
    runner.onState.on((state) => states.push(state));
    runner.onOutput.on((event) => {
      output += event.chunk;
    });

    await waitFor(
      () => [...runner.commands().values()].some((command) => command.label === 'npm run start'),
      'the host to share npm start',
    );
    const commandId = [...runner.commands()].find(
      ([, command]) => command.label === 'npm run start',
    )?.[0];
    assert.ok(commandId !== undefined);
    assert.equal(runner.canRun(), false);

    runner.start(commandId);
    await waitFor(
      () => states.some((state) => state.requested && state.state === 'denied'),
      'the host to deny a guest without run permission',
    );
    assert.equal(approvals.runs.length, 0);

    host.runner.grant(identity.userId);
    await waitFor(() => runner.canRun(), 'the guest to see its run permission');
    runner.start(commandId);
    await waitFor(
      () => states.some((state) => state.state === 'exited'),
      'npm start to finish on the host',
      RUN_TIMEOUT_MS,
    );

    assert.deepEqual(
      approvals.runs.map((request) => [request.name, request.label]),
      [['Kofi', 'npm run start']],
    );
    assert.equal(states.find((state) => state.state === 'exited')?.exitCode, 0);
    assert.equal(states.find((state) => state.state === 'running')?.startedBy, identity.userId);
    assert.ok(
      output.includes(`Listening with key ${maskFor('API_KEY')}`),
      `the masked line is missing from: ${output}`,
    );
    assert.ok(output.includes(`token=${maskFor('API_KEY')}`));
    assert.equal(output.includes(SECRET), false);
    assert.equal(output.includes(encodeURIComponent(SECRET)), false);
    await waitFor(
      () => runner.commands().get(commandId)?.state === 'exited',
      'the room to show the command finished',
    );

    runner.dispose();
    guest.client.close();
  });
});
