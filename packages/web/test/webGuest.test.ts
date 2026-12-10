import { copyText, encodeFilePayload, readCredits, toRelativePosition } from '@coedit/core';
import { CLOSE_CODES, generateDeviceKeyPair } from '@coedit/protocol';
import type * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { browserFetch, browserSocket } from '../src/browserNet.js';
import { closeMessage } from '../src/closeText.js';
import { WebGuest, WebJoinError } from '../src/webGuest.js';
import { hostRoom, startRelay, waitFor, type TestHost, type TestRelay } from './support.js';

let relay: TestRelay;
const cleanups: (() => void)[] = [];

beforeAll(async () => {
  relay = await startRelay();
});

afterAll(async () => {
  await relay.close();
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

async function host(
  files: Parameters<typeof hostRoom>[1],
  approveAs?: Parameters<typeof hostRoom>[2],
): Promise<TestHost> {
  const created = await hostRoom(relay, files, approveAs);
  cleanups.push(() => {
    created.close();
  });
  return created;
}

async function guest(
  room: TestHost,
  name = 'Wren',
  onWaitingForHost?: () => void,
): Promise<WebGuest> {
  const joined = await WebGuest.join({
    invite: room.invite,
    name,
    keys: generateDeviceKeyPair(),
    fetch: browserFetch,
    connect: browserSocket,
    clientVersion: 'web-test',
    ...(onWaitingForHost === undefined ? {} : { onWaitingForHost }),
  });
  cleanups.push(() => {
    joined.leave();
  });
  return joined;
}

function copyOf(doc: Y.Doc | null): string | null {
  return doc === null ? null : copyText(doc).toJSON();
}

describe('WebGuest', () => {
  it('joins after approval, sees the files and edits text both ways', async () => {
    const room = await host([
      { path: 'src/app.ts', content: 'const a = 1;\n' },
      { path: '.env', entry: { protected: true } },
    ]);
    let waited = false;
    const wren = await guest(room, 'Wren', () => {
      waited = true;
    });

    expect(waited).toBe(true);
    expect(wren.role).toBe('editor');
    expect(wren.canEdit).toBe(true);
    expect(wren.hostName).toBe('Hana');
    expect(wren.hostPresent).toBe(true);
    expect([...wren.files().values()].map((entry) => entry.path).sort()).toEqual([
      '.env',
      'src/app.ts',
    ]);

    const fileId = room.fileIds.get('src/app.ts') ?? '';
    const text = await wren.openText(fileId);
    expect(text.toJSON()).toBe('const a = 1;\n');
    expect(await wren.openText(fileId)).toBe(text);

    text.insert(0, '// browser\n');
    await waitFor(
      () => room.text('src/app.ts').toJSON().startsWith('// browser\n'),
      'the host to see the edit',
    );
    room.text('src/app.ts').insert(room.text('src/app.ts').length, 'export {};\n');
    await waitFor(() => text.toJSON().endsWith('export {};\n'), 'the guest to see the host edit');
    expect(text.toJSON()).toBe('// browser\nconst a = 1;\nexport {};\n');

    await waitFor(() => readCredits(room.roomDoc).has(wren.userId), 'the guest credit');
    expect(readCredits(room.roomDoc).get(wren.userId)).toEqual({ name: 'Wren', email: null });

    await expect(wren.openText(room.fileIds.get('.env') ?? '')).rejects.toBeInstanceOf(
      WebJoinError,
    );
    await expect(wren.openText('missing')).rejects.toThrow(/no longer shared/);
  });

  it('shares presence, follows the host and comments through the host', async () => {
    const room = await host([{ path: 'notes.md', content: 'one\ntwo\nthree\n' }]);
    const wren = await guest(room);
    const ama = await guest(room, 'Ama');
    const fileId = room.fileIds.get('notes.md') ?? '';
    const text = await wren.openText(fileId);
    const amaText = await ama.openText(fileId);

    ama.presence.update({
      fileId,
      selections: [
        { anchor: toRelativePosition(amaText, 4), head: toRelativePosition(amaText, 7) },
      ],
    });
    await waitFor(
      () => wren.people().some((person) => person.name === 'Ama' && person.fileId === fileId),
      'Ama to appear in Wren’s file',
    );
    const people = wren.people();
    expect(people[0]).toMatchObject({ name: 'Wren', isYou: true });
    expect(people.map((person) => person.name)).toEqual(['Wren', 'Ama', 'Hana']);
    expect(new Set(people.map((person) => person.color)).size).toBe(3);

    const followed: (string | null)[] = [];
    wren.onFollowedTo.on((state) => {
      followed.push(state.fileId);
    });
    wren.follow(ama.userId);
    expect(wren.following).toBe(ama.userId);
    expect(followed.length).toBeGreaterThan(0);
    expect(new Set(followed)).toEqual(new Set([fileId]));
    wren.follow(wren.userId);
    expect(wren.following).toBeNull();

    const outcome = await wren.comments.request({
      kind: 'add',
      fileId,
      start: toRelativePosition(text, 4),
      end: toRelativePosition(text, 7),
      body: 'Rename this?',
    });
    expect(outcome.ok).toBe(true);
    await waitFor(() => ama.comments.threads().size === 1, 'the comment to reach Ama');
    expect([...ama.comments.threads().values()][0]?.comments[0]).toMatchObject({
      name: 'Wren',
      body: 'Rename this?',
    });
  });

  it('follows the host when summoned and stops when they leave', async () => {
    const room = await host([{ path: 'a.txt', content: 'a' }]);
    const wren = await guest(room);
    room.client.send('follow-me', room.invite.roomId, encodeFilePayload('follow-me', {}));
    await waitFor(() => wren.following === room.userId, 'the summons');

    const ended: string[] = [];
    wren.onEnded.on((message) => {
      ended.push(message);
    });
    room.client.sendControl('remove', { userId: wren.userId });
    await waitFor(() => ended.length === 1, 'the guest to be removed');
    expect(ended).toEqual([closeMessage(CLOSE_CODES.removed)]);
    expect(wren.isEnded).toBe(true);
  });

  it('reports a declined request in plain words', async () => {
    const room = await host([{ path: 'a.txt' }], null);
    await expect(guest(room)).rejects.toThrow('The host declined your request to join.');
  });

  it('opens read-only as a viewer and sees other people’s locks', async () => {
    const room = await host([{ path: 'a.txt', content: 'locked text' }], 'viewer');
    const wren = await guest(room);
    expect(wren.canEdit).toBe(false);
    const fileId = room.fileIds.get('a.txt') ?? '';
    const text = room.text('a.txt');
    room.roomDoc.getMap('locks').set('lock1', {
      userId: room.userId,
      name: 'Hana',
      fileId,
      start: toRelativePosition(text, 0),
      end: toRelativePosition(text, 6, -1),
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    await waitFor(() => wren.locks(fileId).length === 1, 'the lock');
    expect(wren.locks('other')).toEqual([]);
  });

  it('suggests changes while suggesting and shows them once the host accepts', async () => {
    const room = await host([{ path: 'app.ts', content: 'let total = 1;\n' }]);
    const web = await guest(room);
    room.suggestions.setSuggesting(web.userId, true);
    room.registry.flush();
    await waitFor(() => web.suggesting && web.role === 'viewer', 'the guest to suggest');
    expect(web.canType).toBe(true);
    const fileId = room.fileIds.get('app.ts') ?? '';
    const live = await web.openText(fileId);
    const draft = web.editorText(fileId, live);
    expect(draft).not.toBe(live);
    draft.doc?.transact(() => {
      draft.delete(12, 1);
      draft.insert(12, '2');
    }, 'typing');
    await waitFor(() => room.suggestions.suggestions().size === 1, 'the host to get it');
    expect(room.text('app.ts').toJSON()).toBe('let total = 1;\n');
    expect(live.toJSON()).toBe('let total = 1;\n');
    const [id] = [...room.suggestions.suggestions().keys()];
    expect(await room.suggestions.request({ kind: 'accept', ids: [id ?? ''] })).toEqual({
      ok: true,
      ids: [id],
    });
    room.registry.flush();
    await waitFor(
      () =>
        live.toJSON() === 'let total = 2;\n' &&
        draft.toJSON() === 'let total = 2;\n' &&
        web.draftOf(fileId)?.list().length === 0,
      'the accepted change to replace the suggestion',
    );
    room.suggestions.setSuggesting(web.userId, false);
    room.registry.flush();
    await waitFor(() => !web.suggesting && web.canEdit, 'the guest to edit directly again');
    expect(web.draftOf(fileId)).toBeNull();
  });

  it('chats with the AI and reviews the files it proposes', async () => {
    const room = await host([{ path: 'app.ts', content: 'let total = 1;\n' }]);
    const web = await guest(room);
    const applied: string[] = [];
    room.ai.setHandler({
      answer: (ask) =>
        Promise.resolve({ text: `You asked: ${ask.text}`, fileId: null, suggestionIds: [] }),
      applyFile: (change) => {
        applied.push(change.path);
        return Promise.resolve(null);
      },
    });
    const state = room.ai.invite('Helper', 'Helper (AI)');
    room.registry.flush();
    await waitFor(() => web.ai.state()?.aiId === state.aiId, 'the AI to arrive');
    expect(web.people().find((person) => person.isAi)?.name).toBe('Helper (AI)');
    expect(web.ai.canAsk()).toBe(true);
    const sent = web.ai.ask({ text: 'what is total?', fileId: null, lines: null });
    await waitFor(() => {
      room.registry.flush();
      return web.ai.messages().some(([, message]) => message.text === 'You asked: what is total?');
    }, 'the answer');
    await expect(sent).resolves.toMatchObject({ ok: true });
    const [id] = room.ai.propose('ask1', [
      { kind: 'create', path: 'notes.md', to: null, content: '# Notes' },
    ]);
    room.registry.flush();
    await waitFor(() => web.ai.files().size === 1, 'the proposal');
    expect(web.ai.canReview()).toBe(true);
    await expect(web.ai.decide(id ?? '', true)).resolves.toEqual({ ok: true, askId: id });
    expect(applied).toEqual(['notes.md']);
    await waitFor(() => {
      room.registry.flush();
      return web.ai.files().size === 0;
    }, 'the proposal to clear');
    room.ai.remove();
    room.registry.flush();
    await waitFor(() => web.people().every((person) => !person.isAi), 'the AI to leave');
  });

  it('raises a hand and edits a private exercise copy only the host sees', async () => {
    const classRelay = await startRelay();
    const room = await hostRoom(classRelay, [{ path: 'app.ts', content: 'let total = 1;\n' }]);
    cleanups.push(() => {
      room.close();
      void classRelay.close();
    });
    const web = await guest(room);
    const other = await guest(room, 'Kofi');
    const flush = (): void => {
      room.registry.flush();
    };
    room.classroom.start();
    flush();
    await waitFor(() => web.classroom.state() !== null, 'classroom mode');
    web.classroom.raiseHand(true);
    await waitFor(() => {
      flush();
      return room.classroom.handRaised(web.userId);
    }, 'the raised hand');
    await waitFor(() => {
      flush();
      return other.people().some((person) => person.handRaised);
    }, 'the hand to show');
    room.classroom.startExercise(
      'Sums',
      [{ path: 'sum.py', content: 'total = 0\n' }],
      [web.userId],
    );
    flush();
    await waitFor(() => web.classroom.copyDoc('sum.py') !== null, 'the copy');
    const copy = web.classroom.copyDoc('sum.py');
    await waitFor(() => copyOf(copy) === 'total = 0\n', 'the copy contents');
    copy?.getText('content').insert(0, '# mine\n');
    await waitFor(
      () => copyOf(room.classroom.copyDoc(web.userId, 'sum.py')) === '# mine\ntotal = 0\n',
      'the host to see the copy',
    );
    expect(other.classroom.myCopies().size).toBe(0);
    expect(other.classroom.copyDoc('sum.py')).toBeNull();
    room.classroom.startInterview(30 * 60_000);
    flush();
    await waitFor(() => web.classroom.interview() !== null, 'the interview');
  });
});
