import {
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  LOCAL_ORIGIN,
  readSuggesters,
  readSuggestions,
  toRelativePosition,
  writeSuggester,
  writeSuggestions,
  type ReceivedMessage,
  type Suggestion,
} from '@coedit/core';
import type { GuestRole, Role } from '@coedit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  GuestSuggestions,
  HostSuggestions,
  type SuggestionClient,
} from '../../src/suggestions/suggestionService.js';
import {
  describeChange,
  snippet,
  suggestionErrorText,
} from '../../src/suggestions/suggestionText.js';

const SOURCE = 'const answer = 41;\n';

interface Sent {
  readonly type: string;
  readonly payload: Uint8Array;
  readonly to: string | undefined;
}

function fakeClient(roles: Record<string, Role>) {
  const onMessage = new Emitter<ReceivedMessage>();
  const onParticipantJoined = new Emitter<string>();
  const participants = new Map(Object.keys(roles).map((userId) => [userId, {}]));
  const sent: Sent[] = [];
  const client = {
    onMessage,
    onParticipantJoined,
    participants,
    send: (type: string, _docId: string, payload: Uint8Array, to?: string) => {
      sent.push({ type, payload, to });
    },
    roleOf: (userId: string) => roles[userId] ?? null,
    profileOf: (userId: string) =>
      userId in roles ? { name: `Name ${userId}`, github: null } : null,
  } as unknown as SuggestionClient;
  return { client, onMessage, onParticipantJoined, sent };
}

function counter(prefix: string) {
  let next = 0;
  return () => {
    next += 1;
    return `${prefix}${String(next)}`;
  };
}

function message(from: string, type: ReceivedMessage['type'], payload: Uint8Array) {
  return { type, docId: 'room', from, payload, directed: true } as ReceivedMessage;
}

function hostRoom(
  roles: Record<string, Role> = { host: 'host', ama: 'viewer', kofi: 'editor' },
  lockedFor: readonly string[] = [],
) {
  const roomDoc = new Y.Doc();
  const text = new Y.Doc().getText('content');
  text.insert(0, SOURCE);
  const fake = fakeClient(roles);
  const credited: string[] = [];
  const roleSets: [string, GuestRole][] = [];
  const suggestions = new HostSuggestions({
    roomId: 'room',
    roomDoc,
    client: fake.client,
    userId: 'host',
    displayName: 'Host',
    textOf: (fileId) => (fileId === 'f1' ? text : null),
    load: (fileId) => Promise.resolve(fileId === 'f1' ? text : null),
    setRole: (userId, role) => {
      roleSets.push([userId, role]);
    },
    credit: (fileId, authorId) => {
      credited.push(`${authorId}@${fileId}`);
    },
    locked: (userId, _fileId, edit) => lockedFor.includes(userId) && edit.offset < 17,
    newId: counter('r'),
    now: () => 1_000,
  });
  const propose = (
    from: string,
    ...changes: readonly (readonly [id: string, from: number, to: number, insert: string])[]
  ) => {
    fake.onMessage.emit(
      message(
        from,
        'suggest-op',
        encodeFilePayload('suggest-op', {
          requestId: `q${changes.map(([id]) => id).join('')}`,
          operation: {
            kind: 'set',
            fileId: 'f1',
            suggestions: changes.map(([id, start, end, insert]) => {
              const anchor = toRelativePosition(text, start);
              return {
                id,
                start: anchor,
                end: start === end ? anchor : toRelativePosition(text, end, -1),
                insert,
                original: text.toJSON().slice(start, end),
              };
            }),
          },
        }),
      ),
    );
  };
  const results = () =>
    fake.sent
      .filter((sent) => sent.type === 'suggest-result')
      .map((sent) => decodeFilePayload('suggest-result', sent.payload));
  return { roomDoc, text, fake, suggestions, credited, roleSets, propose, results };
}

async function settle(): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('HostSuggestions', () => {
  it('stores a suggester change and applies it exactly when accepted, crediting the author', async () => {
    const room = hostRoom();
    room.suggestions.setSuggesting('ama', true);
    room.propose('ama', ['a1', 15, 17, '42']);
    await settle();
    expect(room.text.toJSON()).toBe(SOURCE);
    expect(readSuggestions(room.roomDoc).get('a1')).toMatchObject({
      authorId: 'ama',
      insert: '42',
      original: '41',
    });
    const outcome = await room.suggestions.request({ kind: 'accept', ids: ['a1'] });
    expect(outcome).toEqual({ ok: true, ids: ['a1'] });
    expect(room.text.toJSON()).toBe('const answer = 42;\n');
    expect(room.credited).toEqual(['ama@f1']);
    expect(readSuggestions(room.roomDoc).size).toBe(0);
  });

  it('does not let a reviewer accept a change inside lines someone else locked', async () => {
    const room = hostRoom(undefined, ['host']);
    room.suggestions.setSuggesting('ama', true);
    room.propose('ama', ['a1', 15, 17, '42']);
    await settle();
    expect(await room.suggestions.request({ kind: 'accept', ids: ['a1'] })).toEqual({
      ok: false,
      error: 'forbidden',
    });
    expect(room.text.toJSON()).toBe(SOURCE);
    expect(readSuggestions(room.roomDoc).has('a1')).toBe(true);
  });

  it('refuses a suggestion whose code changed and suggestions from people not suggesting', async () => {
    const room = hostRoom();
    room.suggestions.setSuggesting('ama', true);
    room.propose('ama', ['a1', 15, 17, '42']);
    room.propose('kofi', ['k1', 0, 5, 'let']);
    await settle();
    expect(room.results()).toContainEqual({ requestId: 'qk1', ok: false, error: 'forbidden' });
    room.text.delete(15, 1);
    expect(await room.suggestions.request({ kind: 'accept', ids: ['a1'] })).toEqual({
      ok: false,
      error: 'stale',
    });
    expect(room.text.toJSON()).toBe('const answer = 1;\n');
  });

  it('lets editors accept, suggesters withdraw their own, and nobody else decide', async () => {
    const room = hostRoom({ host: 'host', ama: 'viewer', kofi: 'editor', yaw: 'viewer' });
    room.suggestions.setSuggesting('ama', true);
    room.propose('ama', ['a1', 6, 12, 'result'], ['a2', 15, 17, '0']);
    await settle();
    const decide = (from: string, kind: 'accept' | 'reject', id: string) => {
      room.fake.onMessage.emit(
        message(
          from,
          'suggest-op',
          encodeFilePayload('suggest-op', {
            requestId: `${from}${kind}`,
            operation: { kind, ids: [id] },
          }),
        ),
      );
    };
    decide('ama', 'accept', 'a1');
    decide('yaw', 'reject', 'a1');
    decide('kofi', 'accept', 'a1');
    decide('ama', 'reject', 'a2');
    await settle();
    expect(room.results()).toEqual(
      expect.arrayContaining([
        { requestId: 'amaaccept', ok: false, error: 'forbidden' },
        { requestId: 'yawreject', ok: false, error: 'forbidden' },
        { requestId: 'kofiaccept', ok: true, ids: ['a1'] },
        { requestId: 'amareject', ok: true, ids: ['a2'] },
      ]),
    );
    expect(room.text.toJSON()).toBe('const result = 41;\n');
  });

  it('never reopens a closed suggestion', async () => {
    const room = hostRoom();
    room.suggestions.setSuggesting('ama', true);
    room.propose('ama', ['a1', 15, 17, '42']);
    await settle();
    await room.suggestions.request({ kind: 'reject', ids: ['a1'] });
    room.propose('ama', ['a1', 15, 17, '43']);
    await settle();
    expect(readSuggestions(room.roomDoc).size).toBe(0);
  });

  it('makes suggesters viewers at the relay and switches editors when everyone suggests', () => {
    const room = hostRoom({ host: 'host', ama: 'editor', kofi: 'editor', yaw: 'viewer' });
    expect(room.suggestions.admit('esi', 'editor', true)).toBe('viewer');
    expect(room.suggestions.admit('kwame', 'editor', false)).toBe('editor');
    room.suggestions.setEveryone(true);
    expect(room.suggestions.everyone).toBe(true);
    expect(room.roleSets).toEqual([
      ['ama', 'viewer'],
      ['kofi', 'viewer'],
    ]);
    expect(room.suggestions.admit('efua', 'editor', false)).toBe('viewer');
    expect(room.suggestions.admit('kojo', 'viewer', false)).toBe('viewer');
    expect([...readSuggesters(room.roomDoc)]).toEqual([
      ['esi', { byRoom: false }],
      ['ama', { byRoom: true }],
      ['kofi', { byRoom: true }],
      ['efua', { byRoom: true }],
    ]);
    room.suggestions.setEveryone(false);
    expect([...readSuggesters(room.roomDoc).keys()]).toEqual(['esi']);
    expect(room.roleSets.slice(2)).toEqual([
      ['ama', 'editor'],
      ['kofi', 'editor'],
      ['efua', 'editor'],
    ]);
  });

  it('undoes changes other people make to the suggestion maps', () => {
    const room = hostRoom();
    room.suggestions.setSuggesting('ama', true);
    const intruder = new Y.Doc();
    Y.applyUpdate(intruder, Y.encodeStateAsUpdate(room.roomDoc));
    writeSuggester(intruder, 'yaw', { byRoom: false });
    writeSuggester(intruder, 'ama', null);
    Y.applyUpdate(room.roomDoc, Y.encodeStateAsUpdate(intruder, Y.encodeStateVector(room.roomDoc)));
    expect([...readSuggesters(room.roomDoc).keys()]).toEqual(['ama']);
  });
});

function guestRoom() {
  const roomDoc = new Y.Doc();
  const text = new Y.Doc().getText('content');
  text.insert(0, SOURCE);
  const fake = fakeClient({ host: 'host', ama: 'viewer' });
  const failures: string[] = [];
  const suggestions = new GuestSuggestions({
    roomId: 'room',
    roomDoc,
    client: fake.client,
    userId: 'ama',
    displayName: 'Ama',
    textOf: (fileId) => (fileId === 'f1' ? text : null),
    hostUserId: 'host',
    newId: counter('g'),
    sendDelayMs: 10,
    onSendFailed: (error) => {
      failures.push(error);
    },
  });
  return { roomDoc, text, fake, suggestions, failures };
}

describe('GuestSuggestions', () => {
  it('follows the suggesting flag the host writes', () => {
    const room = guestRoom();
    const modes: boolean[] = [];
    room.suggestions.onDidChangeMode.on((on) => {
      modes.push(on);
    });
    writeSuggester(room.roomDoc, 'ama', { byRoom: false });
    writeSuggester(room.roomDoc, 'ama', null);
    expect(modes).toEqual([true, false]);
  });

  it('sends typing as suggestions and drops them once the host closes them', async () => {
    vi.useFakeTimers();
    const room = guestRoom();
    writeSuggester(room.roomDoc, 'ama', { byRoom: false });
    const draft = room.suggestions.ensureDraft('f1', room.text);
    draft.draft.doc?.transact(() => {
      draft.draft.delete(15, 2);
      draft.draft.insert(15, '42');
    }, LOCAL_ORIGIN);
    expect(room.text.toJSON()).toBe(SOURCE);
    await vi.advanceTimersByTimeAsync(20);
    const sent = room.fake.sent.find((item) => item.type === 'suggest-op');
    const payload = sent === undefined ? null : decodeFilePayload('suggest-op', sent.payload);
    expect(sent?.to).toBe('host');
    expect(payload?.operation).toMatchObject({
      kind: 'set',
      fileId: 'f1',
      suggestions: [{ insert: '2', original: '1' }],
    });
    const [stored] = draft.list();
    if (stored === undefined) {
      throw new Error('missing suggestion');
    }
    const suggestion: Suggestion = {
      authorId: 'ama',
      name: 'Ama',
      fileId: 'f1',
      start: stored.start,
      end: stored.end,
      insert: stored.insert,
      original: stored.original,
      createdAt: 1,
      updatedAt: 1,
    };
    writeSuggestions(room.roomDoc, new Map([[stored.id, suggestion]]));
    writeSuggestions(room.roomDoc, new Map());
    expect(draft.draft.toJSON()).toBe(SOURCE);
    room.suggestions.dispose();
  });

  it('answers requests from the host result and times out without one', async () => {
    vi.useFakeTimers();
    const room = guestRoom();
    const answered = room.suggestions.request({ kind: 'accept', ids: ['x'] });
    const sent = room.fake.sent.at(-1);
    const request = sent === undefined ? null : decodeFilePayload('suggest-op', sent.payload);
    room.fake.onMessage.emit(
      message(
        'host',
        'suggest-result',
        encodeFilePayload('suggest-result', {
          requestId: request?.requestId ?? '',
          ok: false,
          error: 'forbidden',
        }),
      ),
    );
    await expect(answered).resolves.toEqual({ ok: false, error: 'forbidden' });
    const silent = room.suggestions.request({ kind: 'reject', ids: ['x'] });
    const expectation = expect(silent).rejects.toThrow('did not answer');
    await vi.advanceTimersByTimeAsync(20_000);
    await expectation;
  });
});

describe('suggestion text', () => {
  it('describes changes briefly', () => {
    expect(describeChange('', 'x')).toBe('Add “x”');
    expect(describeChange('old', '')).toBe('Delete “old”');
    expect(describeChange('a\nb', 'c')).toBe('Replace “a⏎b” with “c”');
    expect(snippet('x'.repeat(50))).toHaveLength(40);
    expect(suggestionErrorText('stale')).toContain('changed that code');
  });
});
