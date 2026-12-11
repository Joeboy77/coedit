import * as assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  copyText,
  decodeFilePayload,
  GuestClassroom,
  readRoomMeta,
  type ReceivedMessage,
} from '@coedit/core';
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

const LOOPS = 'for i in range(3):\n    pass\n';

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

function copyIdsIn(messages: readonly ReceivedMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.type === 'copy-sync' || message.type === 'copy-update') {
      const payload = decodeFilePayload(message.type, message.payload);
      if (payload !== null) {
        ids.add(payload.copyId);
      }
    }
  }
  return ids;
}

describe('classroom and interview mode', () => {
  it('runs an exercise where each student works alone and the teacher collects every copy', async function () {
    this.timeout(90_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-class-'));
    writeFileSync(join(root, 'loops.py'), LOOPS);
    writeFileSync(join(root, 'README.md'), '# Course\n');
    api.setApprovals(answerJoinsWith({ accept: true, role: 'viewer' }));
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
      const received: ReceivedMessage[] = [];
      peer.client.onMessage.on((message) => {
        received.push(message);
      });
      const roomDoc = new Y.Doc();
      peer.registry.register(invite.roomId, roomDoc);
      await peer.registry.whenSynced(invite.roomId);
      const classroom = new GuestClassroom(
        {
          roomId: invite.roomId,
          roomDoc,
          client: peer.client,
          userId: identity.userId,
          hostUserId: readRoomMeta(roomDoc)?.hostUserId ?? '',
        },
        name,
      );
      return { name, identity, peer, classroom, received };
    };
    const students = [await join_('Ama'), await join_('Kofi'), await join_('Esi')];
    await waitFor(() => session.guests().length === 3, 'everyone to join');

    await vscode.commands.executeCommand(COMMAND_IDS.classroomStart);
    await waitFor(
      () => students.every((student) => student.classroom.state() !== null),
      'students to see classroom mode',
    );
    for (const student of students) {
      student.classroom.raiseHand(true);
    }
    await waitFor(() => session.classroom.raisedHands().length === 3, 'three raised hands');
    const [ama, kofi, esi] = students;
    assert.ok(ama && kofi && esi);
    await vscode.commands.executeCommand(COMMAND_IDS.classroomLowerHand, {
      userId: ama.identity.userId,
    });
    await waitFor(() => !ama.classroom.handRaised(), 'the teacher to lower a hand');

    const exerciseId = await vscode.commands.executeCommand<string | null>(
      COMMAND_IDS.classroomStartExercise,
      { name: 'Loops', paths: ['loops.py'] },
    );
    assert.ok(exerciseId);
    for (const student of students) {
      await waitFor(() => {
        const doc = student.classroom.copyDoc('loops.py');
        return doc !== null && copyText(doc).toJSON() === LOOPS;
      }, `${student.name}'s copy`);
      const doc = student.classroom.copyDoc('loops.py');
      assert.ok(doc);
      copyText(doc).insert(0, `# by ${student.name}\n`);
    }
    for (const student of students) {
      await waitFor(() => {
        const doc = session.classroom.copyDoc(student.identity.userId, 'loops.py');
        return doc !== null && copyText(doc).toJSON().startsWith(`# by ${student.name}\n`);
      }, `the teacher to see ${student.name}'s work`);
    }
    for (const student of students) {
      const own = new Set(student.classroom.myCopies().values());
      const seen = copyIdsIn(student.received);
      assert.ok(seen.size > 0);
      assert.deepEqual(
        [...seen].filter((id) => !own.has(id)),
        [],
      );
      const doc = student.classroom.copyDoc('loops.py');
      const others = students.filter((other) => other !== student);
      assert.equal(
        others.some((other) => (doc === null ? '' : copyText(doc).toJSON()).includes(other.name)),
        false,
      );
    }

    const opened = await vscode.commands.executeCommand<string | null>(
      COMMAND_IDS.classroomOpenCopy,
      { student: ama.identity.userId, path: 'loops.py' },
    );
    assert.ok(opened);
    const editor = vscode.window.activeTextEditor;
    assert.ok(editor);
    assert.equal(editor.document.uri.toString(), opened);
    assert.ok(editor.document.getText().startsWith('# by Ama\n'));
    await editor.edit((builder) => {
      builder.insert(new vscode.Position(editor.document.lineCount - 1, 0), '# teacher hint\n');
    });
    await waitFor(() => {
      const doc = ama.classroom.copyDoc('loops.py');
      return doc !== null && copyText(doc).toJSON().includes('# teacher hint');
    }, 'the teacher edit to reach only Ama');
    const kofiCopy = kofi.classroom.copyDoc('loops.py');
    assert.equal(kofiCopy === null ? '' : copyText(kofiCopy).toJSON().includes('hint'), false);
    assert.equal(
      await vscode.commands.executeCommand(COMMAND_IDS.classroomAddNote, {
        body: 'Try printing i.',
        line: 2,
      }),
      true,
    );
    const amaCopyId = ama.classroom.copyIdOf('loops.py') ?? '';
    await waitFor(
      () => ama.classroom.notes(amaCopyId).some((note) => note.body === 'Try printing i.'),
      'the note to reach Ama',
    );
    assert.equal(kofi.classroom.notes(kofi.classroom.copyIdOf('loops.py') ?? '').length, 0);

    const target = mkdtempSync(join(tmpdir(), 'coedit-collected-'));
    const base = await vscode.commands.executeCommand<string | null>(COMMAND_IDS.classroomCollect, {
      folder: target,
    });
    assert.equal(base, vscode.Uri.file(join(target, 'Loops')).fsPath);
    for (const student of students) {
      const path = join(target, 'Loops', student.name, 'loops.py');
      assert.ok(existsSync(path), `${path} exists`);
      assert.ok(readFileSync(path, 'utf8').startsWith(`# by ${student.name}\n`));
    }
    assert.ok(readFileSync(join(target, 'Loops', 'Ama', 'loops.py'), 'utf8').includes('hint'));
    assert.equal(readFileSync(join(root, 'loops.py'), 'utf8'), LOOPS);

    await vscode.commands.executeCommand(COMMAND_IDS.classroomEndExercise);
    await waitFor(
      () => students.every((student) => student.classroom.myCopies().size === 0),
      'the exercise to end for everyone',
    );
    for (const student of students) {
      student.classroom.dispose();
      student.peer.client.close();
    }
  });

  it('times an interview, keeps private notes on the host and writes a summary', async function () {
    this.timeout(60_000);
    const api = await coeditApi();
    const root = mkdtempSync(join(tmpdir(), 'coedit-interview-'));
    writeFileSync(join(root, 'task.ts'), 'export const answer = 0;\n');
    api.setApprovals(answerJoinsWith({ accept: true, role: 'editor' }));
    const session = await api.sessions.host(
      folderShareRequest(vscode.Uri.file(root)),
      relay.serverUrl,
    );
    const invite = parseInviteLink(linkOf(session));
    assert.ok(invite);
    const identity = await signInPeer(relay, 'Candidate');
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
    const candidate = new GuestClassroom(
      {
        roomId: invite.roomId,
        roomDoc,
        client: peer.client,
        userId: identity.userId,
        hostUserId: readRoomMeta(roomDoc)?.hostUserId ?? '',
      },
      'Candidate',
    );
    await waitFor(() => session.guests().length === 1, 'the candidate to join');

    await vscode.commands.executeCommand(COMMAND_IDS.interviewStart, { minutes: 45 });
    await waitFor(() => candidate.interview()?.durationMs === 45 * 60_000, 'the shared timer');
    const notesPath = await vscode.commands.executeCommand<string>(COMMAND_IDS.interviewNotes);
    assert.ok(notesPath);
    assert.equal(notesPath.startsWith(root), false);
    const notesEditor = vscode.window.activeTextEditor;
    assert.ok(notesEditor);
    await notesEditor.edit((builder) => {
      builder.insert(
        new vscode.Position(notesEditor.document.lineCount, 0),
        'Private: explained recursion clearly.\n',
      );
    });
    await notesEditor.document.save();

    const document = await vscode.workspace.openTextDocument(
      vscode.Uri.file(join(root, 'task.ts')),
    );
    const taskEditor = await vscode.window.showTextDocument(document);
    await taskEditor.edit((builder) => {
      builder.insert(new vscode.Position(0, 0), '// started\n');
    });

    const summaryPath = await vscode.commands.executeCommand<string | null>(
      COMMAND_IDS.interviewEnd,
    );
    assert.ok(summaryPath);
    await waitFor(() => candidate.interview()?.endedAt !== null, 'the timer to stop for everyone');
    const summary = readFileSync(summaryPath, 'utf8');
    assert.ok(summary.includes('- Candidate'));
    assert.ok(summary.includes('task.ts:'));
    assert.ok(summary.includes('Private: explained recursion clearly.'));
    const everything = received
      .map((message) => new TextDecoder().decode(message.payload))
      .join('');
    assert.equal(everything.includes('explained recursion'), false);
    candidate.dispose();
    peer.client.close();
  });
});
