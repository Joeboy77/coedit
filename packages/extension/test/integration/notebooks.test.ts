import * as assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cellIds,
  cellSource,
  decodeFilePayload,
  deleteCells,
  encodeFilePayload,
  insertCells,
  parseIpynb,
  Presence,
  placeCells,
  readCell,
  readManifest,
  readOutputs,
  readRoomMeta,
  STDOUT_MIME,
  toAbsoluteIndex,
  toRelativePosition,
  writeManifestEntry,
  writeNotebook,
  writeOutputs,
  writeRoomMeta,
  type FilePayload,
  type Participant,
  type ReceivedMessage,
} from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { EXTENSION_ID } from '../../src/constants.js';
import { folderShareRequest } from '../../src/host/shareRequests.js';
import { parseInviteLink } from '../../src/session/inviteLink.js';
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

const SECRET = 'hunter2-notebook-secret';

const NOTEBOOK = JSON.stringify({
  cells: [
    { cell_type: 'markdown', metadata: {}, source: ['# Analysis'] },
    {
      cell_type: 'code',
      execution_count: null,
      metadata: {},
      outputs: [],
      source: ['total = 1'],
    },
  ],
  metadata: { language_info: { name: 'python' } },
  nbformat: 4,
  nbformat_minor: 5,
});

let relay: LocalRelay;
let testKernel: vscode.NotebookController | null = null;

before(async () => {
  await initCrypto();
  relay = await startLocalRelay();
});

after(async () => {
  testKernel?.dispose();
  await relay.server.close();
});

afterEach(async () => {
  const api = await coeditApi();
  api.sessions.end();
  api.setApprovals(null);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

function sources(doc: Y.Doc): string[] {
  return cellIds(doc).map((id) => readCell(doc, id)?.source ?? '');
}

function notebookSources(notebook: vscode.NotebookDocument): string[] {
  return notebook.getCells().map((cell) => cell.document.getText());
}

function sameSources(left: readonly string[], right: readonly string[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function stateOf(notebook: vscode.NotebookDocument, doc: Y.Doc): () => string {
  return () =>
    `Editor: ${JSON.stringify(notebookSources(notebook))} Shared: ${JSON.stringify(sources(doc))}`;
}

function usesLf(notebook: vscode.NotebookDocument): boolean {
  return notebook.getCells().every((cell) => cell.document.eol === vscode.EndOfLine.LF);
}

function fakeKernel(): vscode.NotebookController {
  const controller = vscode.notebooks.createNotebookController(
    'coedit-test-kernel',
    'jupyter-notebook',
    'Test kernel',
    async (cells, _notebook, self) => {
      for (const cell of cells) {
        const execution = self.createNotebookCellExecution(cell);
        execution.executionOrder = 7;
        execution.start();
        await execution.replaceOutput([
          new vscode.NotebookCellOutput([
            vscode.NotebookCellOutputItem.stdout(`ran ${cell.document.getText()} with ${SECRET}\n`),
          ]),
        ]);
        execution.end(true);
      }
    },
  );
  controller.supportsExecutionOrder = true;
  return controller;
}

describe('shared notebooks', () => {
  it('co-edits a notebook with no lost edits and runs cells only for people the host allows', async function () {
    this.timeout(120_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-notebook-'));
    writeFileSync(join(root, 'analysis.ipynb'), NOTEBOOK);
    writeFileSync(join(root, '.env'), `API_TOKEN=${SECRET}\n`);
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
    const received: ReceivedMessage[] = [];
    peer.client.onMessage.on((message) => {
      received.push(message);
    });
    const roomDoc = new Y.Doc();
    peer.registry.register(invite.roomId, roomDoc);
    await peer.registry.whenSynced(invite.roomId);
    const hostUserId = readRoomMeta(roomDoc)?.hostUserId ?? '';
    const entry = [...readManifest(roomDoc)].find(([, value]) => value.path === 'analysis.ipynb');
    assert.ok(entry);
    assert.equal(entry[1].kind, 'notebook');
    const fileId = entry[0];

    const uri = vscode.Uri.file(join(root, 'analysis.ipynb'));
    const notebook = await vscode.workspace.openNotebookDocument(uri);
    const editor = await vscode.window.showNotebookDocument(notebook);

    const doc = new Y.Doc();
    peer.registry.register(fileId, doc);
    peer.client.send(
      'doc-open',
      invite.roomId,
      encodeFilePayload('doc-open', { fileId }),
      hostUserId,
    );
    await peer.registry.whenSynced(fileId);
    await waitFor(
      () => sameSources(sources(doc), ['# Analysis', 'total = 1']),
      'the notebook at the guest',
    );
    const [, codeId = ''] = cellIds(doc);
    await waitFor(() => usesLf(notebook), 'the host cells to use LF line endings');

    const codeCell = notebook.cellAt(1);
    const hostEdit = new vscode.WorkspaceEdit();
    hostEdit.insert(codeCell.document.uri, new vscode.Position(0, 9), '\ntotal += 2');
    cellSource(doc, codeId)?.insert(0, '# guest\n');
    const added = insertCells(
      doc,
      codeId,
      [{ kind: 'code', language: 'python', source: 'print(total)', metadata: {} }],
      randomId,
    );
    assert.equal(await vscode.workspace.applyEdit(hostEdit), true);
    peer.registry.flush();
    const expected = ['# Analysis', '# guest\ntotal = 1\ntotal += 2', 'print(total)'];
    await waitFor(
      () => sameSources(notebookSources(notebook), expected) && sameSources(sources(doc), expected),
      'both edits on both sides',
      10_000,
      stateOf(notebook, doc),
    );

    await waitFor(() => usesLf(notebook), 'the new cell to use LF line endings');
    const typed = new vscode.WorkspaceEdit();
    typed.insert(notebook.cellAt(2).document.uri, new vscode.Position(0, 0), 'x = 0\n');
    await vscode.workspace.applyEdit(typed);
    const removeFirst = new vscode.WorkspaceEdit();
    removeFirst.set(uri, [vscode.NotebookEdit.deleteCells(new vscode.NotebookRange(0, 1))]);
    assert.equal(await vscode.workspace.applyEdit(removeFirst), true);
    await waitFor(
      () => sameSources(sources(doc), ['# guest\ntotal = 1\ntotal += 2', 'x = 0\nprint(total)']),
      'the host deletion and typing at the guest',
      10_000,
      stateOf(notebook, doc),
    );
    placeCells(doc, null, added);
    peer.registry.flush();
    await waitFor(
      () =>
        sameSources(notebookSources(notebook), [
          'x = 0\nprint(total)',
          '# guest\ntotal = 1\ntotal += 2',
        ]),
      'the guest move at the host',
      10_000,
      stateOf(notebook, doc),
    );
    deleteCells(doc, added);
    peer.registry.flush();
    await waitFor(
      () => notebook.cellCount === 1,
      'the guest deletion at the host',
      10_000,
      stateOf(notebook, doc),
    );

    await waitFor(
      () => parseIpynb(readFileSync(join(root, 'analysis.ipynb'), 'utf8'))?.cells.length === 1,
      'the host to save the notebook',
      15_000,
    );
    assert.equal(
      parseIpynb(readFileSync(join(root, 'analysis.ipynb'), 'utf8'))?.cells[0]?.source,
      '# guest\ntotal = 1\ntotal += 2',
    );

    const codeText = cellSource(doc, codeId);
    assert.ok(codeText);
    const presence = new Presence(
      roomDoc,
      identity.userId,
      {
        user: { id: identity.userId, name: 'Ama' },
        fileId,
        selections: [
          { anchor: toRelativePosition(codeText, 3), head: toRelativePosition(codeText, 3) },
        ],
        visible: null,
        following: null,
        typingAt: null,
      },
      {
        send: (payload, to) => {
          peer.client.send('awareness', invite.roomId, payload, to);
        },
      },
    );
    peer.client.onMessage.on((message) => {
      if (message.type === 'awareness') {
        presence.handleMessage(message.from, message.payload);
      }
    });
    await waitFor(
      () =>
        session.presence
          .people()
          .some((person) => person.name === 'Ama' && person.filePath === 'analysis.ipynb'),
      'the guest in the notebook',
    );
    await vscode.commands.executeCommand('coedit.jumpToParticipant', identity.userId);
    const jumped = vscode.window.activeTextEditor;
    assert.equal(jumped?.document.uri.toString(), notebook.cellAt(0).document.uri.toString());
    assert.equal(jumped.document.offsetAt(jumped.selection.active), 3);
    jumped.selection = new vscode.Selection(
      jumped.document.positionAt(10),
      jumped.document.positionAt(12),
    );
    const hostHead = (): number | null => {
      const host: Participant | undefined = presence.participants()[0];
      const range = host?.state.selections[0];
      return host?.state.fileId !== fileId || range === undefined
        ? null
        : toAbsoluteIndex(codeText, range.head);
    };
    await waitFor(() => hostHead() === 12, 'the host cursor in the cell at the guest');

    testKernel ??= fakeKernel();
    await vscode.commands.executeCommand('notebook.selectKernel', {
      notebookEditor: editor,
      id: 'coedit-test-kernel',
      extension: EXTENSION_ID,
    });
    const results = (): FilePayload<'fs-result'>[] =>
      received
        .filter((message) => message.type === 'fs-result')
        .map((message) => decodeFilePayload('fs-result', message.payload))
        .filter((payload): payload is FilePayload<'fs-result'> => payload !== null);
    const run = (requestId: string): void => {
      peer.client.send(
        'cell-run',
        invite.roomId,
        encodeFilePayload('cell-run', { requestId, fileId, cellIds: [codeId] }),
        hostUserId,
      );
    };
    run('refused');
    await waitFor(() => results().some((result) => result.requestId === 'refused'), 'the refusal');
    assert.deepEqual(
      results().find((result) => result.requestId === 'refused'),
      { requestId: 'refused', ok: false, error: 'forbidden' },
    );
    assert.equal(readOutputs(doc, codeId).outputs.length, 0);

    session.runner.grant(identity.userId);
    run('allowed');
    await waitFor(
      () => results().some((result) => result.requestId === 'allowed'),
      'the run answer',
      20_000,
    );
    assert.deepEqual(
      results().find((result) => result.requestId === 'allowed'),
      {
        requestId: 'allowed',
        ok: true,
      },
    );
    await waitFor(
      () =>
        readOutputs(doc, codeId).outputs.length > 0 && readOutputs(doc, codeId).success !== null,
      'the finished run at the guest',
      20_000,
    );
    const outputs = readOutputs(doc, codeId);
    const text = outputs.outputs[0]?.items.find((item) => item.mime === STDOUT_MIME)?.text ?? '';
    assert.match(text, /^ran # guest/);
    assert.equal(text.includes(SECRET), false);
    assert.equal(outputs.executionOrder, 7);
    assert.equal(outputs.success, true);

    doc.getMap('outputs').set(codeId, { outputs: [], executionOrder: 1, success: false });
    peer.registry.flush();
    await waitFor(
      () => readOutputs(doc, codeId).success === true,
      'the host to restore its output',
    );
  });

  it('opens a shared notebook as a guest, syncs both ways, shows host output and runs on the host', async function () {
    this.timeout(120_000);
    const api = await coeditApi();
    const key = generateRoomKey();
    const { peer, room, identity } = await hostPeer(relay, 'Notebook Host', key);
    const roomDoc = new Y.Doc();
    writeRoomMeta(roomDoc, {
      protocolVersion: PROTOCOL_VERSION,
      hostUserId: identity.userId,
      createdAt: Date.now(),
      keepAlive: false,
      scopeKind: 'folder',
    });
    const fileId = randomId();
    writeManifestEntry(roomDoc, fileId, {
      path: 'nb.ipynb',
      kind: 'notebook',
      size: 10,
      readOnly: false,
      protected: false,
    });
    const doc = new Y.Doc();
    writeNotebook(
      doc,
      {
        info: { nbformat: 4, nbformat_minor: 5, metadata: {} },
        cells: [
          {
            id: '',
            kind: 'code',
            language: 'python',
            source: 'a = 1',
            metadata: {},
            outputs: { outputs: [], executionOrder: null, success: null },
          },
          {
            id: '',
            kind: 'markup',
            language: 'markdown',
            source: '# Notes',
            metadata: {},
            outputs: { outputs: [], executionOrder: null, success: null },
          },
        ],
      },
      randomId,
    );
    const [firstId = ''] = cellIds(doc);
    peer.registry.register(room.roomId, roomDoc);
    peer.registry.register(fileId, doc);
    const runs: string[][] = [];
    const saves: string[] = [];
    peer.client.onMessage.on((message) => {
      if (message.type === 'cell-run') {
        const payload = decodeFilePayload('cell-run', message.payload);
        if (payload !== null) {
          runs.push(payload.cellIds);
          peer.registry.flush();
          peer.client.send(
            'fs-result',
            room.roomId,
            encodeFilePayload('fs-result', { requestId: payload.requestId, ok: true }),
            message.from,
          );
        }
      } else if (message.type === 'save') {
        const payload = decodeFilePayload('save', message.payload);
        if (payload !== null) {
          saves.push(payload.fileId);
        }
      }
    });
    const session = await api.sessions.join({
      serverUrl: relay.serverUrl,
      roomId: room.roomId,
      inviteToken: room.invite.inviteToken,
      key,
    });
    const uri = vscode.Uri.joinPath(session.rootUri, 'nb.ipynb');
    const notebook = await vscode.workspace.openNotebookDocument(uri);
    await vscode.window.showNotebookDocument(notebook);
    assert.deepEqual(notebookSources(notebook), ['a = 1', '# Notes']);
    assert.equal(notebook.cellAt(1).kind, vscode.NotebookCellKind.Markup);
    const guestSession = session as unknown as {
      notebooks: { bindingFor(uri: vscode.Uri): unknown };
    };
    await waitFor(() => guestSession.notebooks.bindingFor(uri) !== null, 'the notebook binding');
    await waitFor(() => usesLf(notebook), 'the guest cells to use LF line endings');

    const typed = new vscode.WorkspaceEdit();
    typed.insert(notebook.cellAt(0).document.uri, new vscode.Position(0, 5), '\nb = a');
    assert.equal(await vscode.workspace.applyEdit(typed), true);
    const insert = new vscode.WorkspaceEdit();
    insert.set(uri, [
      vscode.NotebookEdit.insertCells(1, [
        new vscode.NotebookCellData(vscode.NotebookCellKind.Code, 'c = 3', 'python'),
      ]),
    ]);
    assert.equal(await vscode.workspace.applyEdit(insert), true);
    await waitFor(
      () => sameSources(sources(doc), ['a = 1\nb = a', 'c = 3', '# Notes']),
      'the guest edits at the host',
      10_000,
      stateOf(notebook, doc),
    );

    insertCells(
      doc,
      null,
      [{ kind: 'code', language: 'python', source: 'import os', metadata: {} }],
      randomId,
    );
    cellSource(doc, firstId)?.insert(0, '# top\n');
    writeOutputs(doc, firstId, {
      outputs: [{ items: [{ mime: STDOUT_MIME, text: 'host says hi\n' }] }],
      executionOrder: 3,
      success: true,
    });
    peer.registry.flush();
    await waitFor(
      () =>
        sameSources(notebookSources(notebook), [
          'import os',
          '# top\na = 1\nb = a',
          'c = 3',
          '# Notes',
        ]),
      'the host edits in the guest notebook',
      10_000,
      stateOf(notebook, doc),
    );
    const decoder = new TextDecoder();
    await waitFor(
      () =>
        notebook
          .cellAt(1)
          .outputs.some((output) =>
            output.items.some((item) => decoder.decode(item.data) === 'host says hi\n'),
          ),
      'the host output in the guest notebook',
      15_000,
    );
    assert.equal(notebook.cellAt(1).executionSummary?.executionOrder, 3);

    await vscode.commands.executeCommand('notebook.cell.execute', {
      ranges: [{ start: 1, end: 2 }],
      document: uri,
    });
    await waitFor(() => runs.some((ids) => ids.includes(firstId)), 'the run request at the host');

    assert.equal(await notebook.save(), true);
    await waitFor(() => saves.includes(fileId), 'the save request at the host');
  });
});
