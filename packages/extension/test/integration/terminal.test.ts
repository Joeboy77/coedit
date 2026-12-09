import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeFilePayload, encodeFilePayload, readRoomMeta, readTerminal } from '@coedit/core';
import { initCrypto } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import { COMMAND_IDS } from '../../src/ui/commandIds.js';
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

const SECRET = 'sk_live_shared_shell_7731';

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
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

function settle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('shared terminal', () => {
  it('lets only allowed guests type into the host shell and masks secrets', async function () {
    this.timeout(90_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-terminal-'));
    writeFileSync(join(root, '.env'), `API_KEY=${SECRET}\n`);
    writeFileSync(join(root, 'app.ts'), 'export const a = 1;\n');
    mkdirSync(join(root, 'sub'));
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const invite = parseInviteLink(linkOf(session));
    assert.ok(invite);
    const identity = await signInPeer(relay, 'Ama');
    const peer = await connectPeer(relay, identity, invite.roomId, invite.key, {
      kind: 'invite',
      inviteToken: invite.inviteToken,
    });
    const roomDoc = new Y.Doc();
    peer.registry.register(invite.roomId, roomDoc);
    await peer.registry.whenSynced(invite.roomId);
    const hostUserId = readRoomMeta(roomDoc)?.hostUserId ?? '';
    let seen = '';
    peer.client.onMessage.on((message) => {
      if (message.type === 'terminal-output') {
        const payload = decodeFilePayload('terminal-output', message.payload);
        seen += payload?.chunk ?? '';
      }
    });
    const type = (line: string): void => {
      const terminalId = readTerminal(roomDoc)?.terminalId ?? '';
      peer.client.send(
        'terminal-input',
        invite.roomId,
        encodeFilePayload('terminal-input', { terminalId, line }),
        hostUserId,
      );
    };

    await vscode.commands.executeCommand(COMMAND_IDS.openSharedTerminal);
    await waitFor(() => readTerminal(roomDoc) !== null, 'the guest to see the terminal');
    const terminal = api.terminals.terminal;
    assert.ok(terminal);

    type('node -e "console.log(\'refused-\' + 6 * 7)"');
    await settle(1_000);
    assert.equal(session.terminal.backlog().includes('refused'), false);

    session.terminal.grant(identity.userId);
    await waitFor(
      () => readTerminal(roomDoc)?.writers.includes(identity.userId) === true,
      'the guest to be allowed',
    );
    type("node -e \"console.log(require('fs').readFileSync('.env', 'utf8'))\"");
    await waitFor(() => seen.includes('••••[API_KEY]'), 'the guest to see masked output');
    assert.ok(seen.includes('Ama$ node -e'));
    assert.equal(seen.includes(SECRET), false);

    type('cd sub');
    type('node -e "console.log(\'cwd=\' + process.cwd())"');
    await waitFor(() => /cwd=.*sub/.test(seen), 'the shell to keep its working folder');

    await vscode.commands.executeCommand(COMMAND_IDS.takeTerminalControl);
    await waitFor(() => readTerminal(roomDoc)?.paused === true, 'the host to take control');
    type('node -e "console.log(\'paused-\' + 6 * 7)"');
    terminal.sendText('node -e "console.log(\'host-\' + 6 * 7)"');
    await waitFor(() => seen.includes('host-42'), 'the host to type while in control');
    await settle(500);
    assert.equal(seen.includes('paused-42'), false);

    await vscode.commands.executeCommand(COMMAND_IDS.closeSharedTerminal);
    await waitFor(() => readTerminal(roomDoc) === null, 'the guest to see the terminal close');
    peer.client.close();
  });
});
