import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readManifest,
  readRoomMeta,
  readTestResults,
  writeManifestEntry,
  writeRoomMeta,
  writeTestResults,
} from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
import { TESTS_SOURCE } from '../../src/tests/testsView.js';
import {
  answerJoinsWith,
  coeditApi,
  connectPeer,
  hostPeer,
  linkOf,
  signInPeer,
  startLocalRelay,
  waitFor,
  type LocalRelay,
} from './support.js';

const SECRET = 'hunter2-test-secret';
const CALC = 'def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a + b\n';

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

function report(root: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" tests="2" failures="1">
    <testcase classname="tests.test_calc" name="test_add" file="tests/test_calc.py" line="1"/>
    <testcase classname="tests.test_calc" name="test_sub" file="tests/test_calc.py" line="4">
      <failure message="assert 4 == 0 (token ${SECRET})">def test_sub():
&gt;       assert sub(2, 2) == 0
${join(root, 'src', 'calc.py')}:5: AssertionError</failure>
    </testcase>
  </testsuite>
</testsuites>
`;
}

describe('shared test results', () => {
  it('shares the host’s test report with everyone and marks the failing line', async function () {
    this.timeout(90_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-tests-'));
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'tests'));
    writeFileSync(join(root, 'src', 'calc.py'), CALC);
    writeFileSync(join(root, 'tests', 'test_calc.py'), 'from src.calc import add, sub\n');
    writeFileSync(join(root, '.env'), `TOKEN=${SECRET}\n`);
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const invite = parseInviteLink(linkOf(session));
    assert.ok(invite);
    const identity = await signInPeer(relay, 'Kofi');
    const peer = await connectPeer(relay, identity, invite.roomId, invite.key, {
      kind: 'invite',
      inviteToken: invite.inviteToken,
    });
    const roomDoc = new Y.Doc();
    peer.registry.register(invite.roomId, roomDoc);
    await peer.registry.whenSynced(invite.roomId);
    assert.ok(readRoomMeta(roomDoc));
    const calcId = [...readManifest(roomDoc)].find(
      ([, entry]) => entry.path === 'src/calc.py',
    )?.[0];
    assert.ok(calcId);

    mkdirSync(join(root, 'test-results'));
    writeFileSync(join(root, 'test-results', 'junit.xml'), report(root));
    await waitFor(() => readTestResults(roomDoc) !== null, 'the shared results', 20_000);
    const results = readTestResults(roomDoc);
    assert.ok(results);
    assert.equal(results.passed, 1);
    assert.equal(results.failed, 1);
    const failure = results.failures[0];
    assert.ok(failure);
    assert.equal(failure.name, 'test_sub');
    assert.equal(failure.fileId, calcId);
    assert.equal(failure.line, 4);
    assert.equal(failure.message.includes(SECRET), false);
    assert.equal(failure.message.toLowerCase().includes(root.toLowerCase()), false);
    assert.match(failure.message, /(^|\s)src[\\/]calc\.py:5: AssertionError/);

    const calcUri = vscode.Uri.file(join(root, 'src', 'calc.py'));
    await waitFor(() => api.tests.diagnosticsFor(calcUri).length === 1, 'the host diagnostic');
    const diagnostic = api.tests.diagnosticsFor(calcUri)[0];
    assert.ok(diagnostic);
    assert.equal(diagnostic.range.start.line, 4);
    assert.equal(diagnostic.source, TESTS_SOURCE);
    assert.equal(diagnostic.severity, vscode.DiagnosticSeverity.Error);

    roomDoc.getMap('tests').set('results', { at: 1 });
    peer.registry.flush();
    await waitFor(() => readTestResults(roomDoc)?.failed === 1, 'the host to restore its results');
  });

  it('shows a failure the host shares inline in the guest’s file', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const key = generateRoomKey();
    const { peer, room, identity } = await hostPeer(relay, 'Test Host', key);
    const roomDoc = new Y.Doc();
    writeRoomMeta(roomDoc, {
      protocolVersion: PROTOCOL_VERSION,
      hostUserId: identity.userId,
      createdAt: Date.now(),
      keepAlive: false,
      scopeKind: 'folder',
    });
    const calcId = randomId();
    writeManifestEntry(roomDoc, calcId, {
      path: 'calc.py',
      kind: 'text',
      size: CALC.length,
      readOnly: false,
      protected: false,
    });
    const calcDoc = new Y.Doc();
    calcDoc.getText('content').insert(0, CALC);
    peer.registry.register(room.roomId, roomDoc);
    peer.registry.register(calcId, calcDoc);
    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    const calcUri = vscode.Uri.joinPath(session.rootUri, 'calc.py');
    writeTestResults(roomDoc, {
      at: Date.now(),
      reports: 1,
      passed: 3,
      failed: 1,
      skipped: 0,
      failures: [
        {
          name: 'test_sub',
          suite: 'tests.test_calc',
          message: 'assert 4 == 0\nmore detail',
          fileId: calcId,
          line: 4,
        },
      ],
    });
    peer.registry.flush();
    await waitFor(() => api.tests.diagnosticsFor(calcUri).length === 1, 'the failure at the guest');
    const diagnostic = api.tests.diagnosticsFor(calcUri)[0];
    assert.ok(diagnostic);
    assert.equal(diagnostic.range.start.line, 4);
    assert.equal(diagnostic.message, 'tests.test_calc › test_sub: assert 4 == 0');
    assert.deepEqual(
      vscode.languages.getDiagnostics(calcUri).map((item) => item.source),
      [TESTS_SOURCE],
    );

    writeTestResults(roomDoc, null);
    peer.registry.flush();
    await waitFor(() => api.tests.diagnosticsFor(calcUri).length === 0, 'the failure to clear');
  });
});
