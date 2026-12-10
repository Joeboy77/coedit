import { initCrypto, type Role } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  aiName,
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  GuestAiRoom,
  HostAiRoom,
  describeFileChange,
  MAX_AI_ASK,
  MAX_AI_FILE_CHANGES,
  MAX_AI_MESSAGES,
  MAX_AI_TEXT,
  mayAsk,
  RateLimit,
  readAiFiles,
  readAiMessages,
  readAiState,
  ROOM_MAPS,
  writeSuggester,
  type AiAsk,
  type AiClient,
  type AiHandler,
  type AiReply,
  type ReceivedMessage,
} from '../src/index.js';

beforeAll(async () => {
  await initCrypto();
});

interface Sent {
  readonly type: string;
  readonly payload: Uint8Array;
  readonly to: string | undefined;
}

function fakeClient(roles: Record<string, Role>) {
  const onMessage = new Emitter<ReceivedMessage>();
  const sent: Sent[] = [];
  const client: AiClient = {
    onMessage,
    send: (type, _docId, payload, to) => {
      sent.push({ type, payload, to });
    },
    roleOf: (userId) => roles[userId] ?? null,
    profileOf: (userId) => (userId in roles ? { name: `Name ${userId}`, github: null } : null),
  };
  return { client, onMessage, sent };
}

function message(from: string, type: ReceivedMessage['type'], payload: Uint8Array) {
  return { type, docId: 'room', from, payload, directed: true } as ReceivedMessage;
}

function counter(prefix: string): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `${prefix}${String(next)}`;
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setup(limit = 3) {
  const roomDoc = new Y.Doc();
  const fake = fakeClient({ host: 'host', ama: 'editor', kofi: 'viewer', esi: 'viewer' });
  let clock = 1_000;
  const room = new HostAiRoom({
    roomId: 'room',
    roomDoc,
    client: fake.client,
    userId: 'host',
    hostUserId: 'host',
    displayName: 'Host',
    limit: () => limit,
    newId: counter('id'),
    now: () => clock,
  });
  const asks: AiAsk[] = [];
  let release: (() => void) | null = null;
  const handler: AiHandler = {
    answer: async (ask): Promise<AiReply> => {
      asks.push(ask);
      if (ask.text === 'wait') {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      if (ask.text === 'fail') {
        throw new Error('model offline');
      }
      return { text: `answer to ${ask.text}`, fileId: ask.fileId, suggestionIds: ['s1'] };
    },
    applyFile: (change) => Promise.resolve(change.path === 'broken.ts' ? 'disk full' : null),
  };
  room.setHandler(handler);
  const tick = (ms: number) => {
    clock += ms;
  };
  const results = (): unknown[] =>
    fake.sent
      .filter((item) => item.type === 'ai-result')
      .map((item) => decodeFilePayload('ai-result', item.payload));
  const guestAsk = async (from: string, text: string, requestId = 'r1') => {
    fake.onMessage.emit(
      message(
        from,
        'ai-ask',
        encodeFilePayload('ai-ask', { requestId, ask: { text, fileId: null, lines: null } }),
      ),
    );
    await settle();
  };
  return {
    roomDoc,
    fake,
    room,
    asks,
    tick,
    results,
    guestAsk,
    release: () => {
      release?.();
    },
  };
}

describe('ai room', () => {
  it('names the AI and decides who may ask', () => {
    expect(aiName('GPT-4o')).toBe('GPT-4o (AI)');
    expect(aiName('  ')).toBe('Assistant (AI)');
    expect(aiName('x'.repeat(100))).toHaveLength(64);
    const state = {
      aiId: 'ai',
      name: 'M (AI)',
      model: 'M',
      direct: false,
      askers: 'editors' as const,
      busy: false,
      presence: null,
      joinedAt: 0,
    };
    expect(mayAsk(null, 'host', 'host', 'host', false)).toBe(false);
    expect(mayAsk(state, 'host', 'host', 'host', false)).toBe(true);
    expect(mayAsk(state, 'ama', 'host', 'editor', false)).toBe(true);
    expect(mayAsk(state, 'kofi', 'host', 'viewer', false)).toBe(false);
    expect(mayAsk(state, 'kofi', 'host', 'viewer', true)).toBe(true);
    expect(mayAsk(state, 'gone', 'host', null, false)).toBe(false);
    expect(mayAsk({ ...state, askers: 'host' }, 'ama', 'host', 'editor', false)).toBe(false);
    expect(mayAsk({ ...state, askers: 'everyone' }, 'kofi', 'host', 'viewer', false)).toBe(true);
  });

  it('limits requests per person within the window', () => {
    let limit = 2;
    const limits = new RateLimit(() => limit, 100);
    expect(limits.take('ama', 0)).toBe(true);
    expect(limits.take('ama', 10)).toBe(true);
    expect(limits.take('ama', 20)).toBe(false);
    expect(limits.take('kofi', 20)).toBe(true);
    expect(limits.take('ama', 105)).toBe(true);
    limit = 5;
    expect(limits.take('ama', 106)).toBe(true);
  });

  it('answers the host and allowed guests and posts the conversation for everyone', async () => {
    const { roomDoc, room, asks, results, guestAsk } = setup();
    await expect(room.ask({ text: 'hi', fileId: null, lines: null })).resolves.toEqual({
      ok: false,
      error: 'no_ai',
    });
    const state = room.invite('GPT', aiName('GPT'));
    expect(readAiState(roomDoc)?.aiId).toBe(state.aiId);
    await expect(
      room.ask({ text: 'explain this', fileId: 'file1', lines: { start: 2, end: 4 } }),
    ).resolves.toEqual({ ok: true, askId: 'id2' });
    await settle();
    await guestAsk('ama', 'add tests');
    await guestAsk('kofi', 'not allowed', 'r2');
    await settle();
    expect(asks.map((ask) => [ask.userId, ask.name, ask.text])).toEqual([
      ['host', 'Host', 'explain this'],
      ['ama', 'Name ama', 'add tests'],
    ]);
    expect(results()).toEqual([
      { requestId: 'r1', ok: true, askId: expect.any(String) as unknown },
      { requestId: 'r2', ok: false, error: 'forbidden' },
    ]);
    const chat = readAiMessages(roomDoc).map(([, item]) => [item.kind, item.name, item.text]);
    expect(chat).toEqual([
      ['ask', 'Host', 'explain this'],
      ['reply', 'GPT (AI)', 'answer to explain this'],
      ['ask', 'Name ama', 'add tests'],
      ['reply', 'GPT (AI)', 'answer to add tests'],
    ]);
    expect(readAiMessages(roomDoc)[1]?.[1].suggestionIds).toEqual(['s1']);
    expect(readAiState(roomDoc)?.busy).toBe(false);
  });

  it('lets suggesters ask when editors may, and follows the host choice of who may ask', async () => {
    const { roomDoc, room, asks, results, guestAsk } = setup();
    room.invite('GPT', 'GPT (AI)');
    writeSuggester(roomDoc, 'kofi', { byRoom: false });
    await guestAsk('kofi', 'from a suggester');
    room.update({ askers: 'host' });
    await guestAsk('ama', 'editor blocked', 'r2');
    room.update({ askers: 'everyone' });
    await guestAsk('esi', 'viewer allowed', 'r3');
    await settle();
    expect(asks.map((ask) => ask.text)).toEqual(['from a suggester', 'viewer allowed']);
    expect(results().map((item) => (item as { ok: boolean }).ok)).toEqual([true, false, true]);
    expect(room.canAskAs('esi')).toBe(true);
  });

  it('allows one request at a time per person, limits guests per hour, and rejects bad input', async () => {
    const { room, results, guestAsk, release, tick } = setup(2);
    room.invite('GPT', 'GPT (AI)');
    await guestAsk('ama', 'wait');
    await guestAsk('ama', 'second', 'r2');
    expect(results().at(-1)).toEqual({ requestId: 'r2', ok: false, error: 'busy' });
    release();
    await settle();
    await guestAsk('ama', 'third', 'r3');
    await settle();
    await guestAsk('ama', 'fourth', 'r4');
    expect(results().at(-1)).toEqual({ requestId: 'r4', ok: false, error: 'rate_limited' });
    tick(60 * 60 * 1_000);
    await guestAsk('ama', 'fifth', 'r5');
    expect(results().at(-1)).toEqual({
      requestId: 'r5',
      ok: true,
      askId: expect.any(String) as unknown,
    });
    await expect(room.ask({ text: '   ', fileId: null, lines: null })).resolves.toEqual({
      ok: false,
      error: 'too_long',
    });
    await expect(
      room.ask({ text: 'x'.repeat(MAX_AI_ASK + 1), fileId: null, lines: null }),
    ).resolves.toEqual({ ok: false, error: 'too_long' });
    for (let index = 0; index < 5; index += 1) {
      await room.ask({ text: `host ${String(index)}`, fileId: null, lines: null });
      await settle();
    }
  });

  it('posts failures as errors, and nothing once the AI is removed', async () => {
    const { roomDoc, room, release } = setup();
    room.invite('GPT', 'GPT (AI)');
    await room.ask({ text: 'fail', fileId: null, lines: null });
    await settle();
    expect(readAiMessages(roomDoc).at(-1)?.[1]).toMatchObject({
      kind: 'error',
      text: 'model offline',
    });
    room.setHandler(null);
    await room.ask({ text: 'nobody home', fileId: null, lines: null });
    await settle();
    expect(readAiMessages(roomDoc).at(-1)?.[1].text).toBe('The AI is not connected right now.');
    room.setHandler({
      answer: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        return { text: 'too late', fileId: null, suggestionIds: [] };
      },
      applyFile: () => Promise.resolve(null),
    });
    await room.ask({ text: 'slow', fileId: null, lines: null });
    room.remove();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(readAiState(roomDoc)).toBeNull();
    expect(readAiMessages(roomDoc)).toEqual([]);
    release();
  });

  it('keeps the chat bounded, clips long replies and puts back changes made by guests', async () => {
    const { roomDoc, room } = setup(1_000);
    room.invite('GPT', 'GPT (AI)');
    room.setHandler({
      answer: () =>
        Promise.resolve({ text: 'y'.repeat(MAX_AI_TEXT + 10), fileId: null, suggestionIds: [] }),
      applyFile: () => Promise.resolve(null),
    });
    for (let index = 0; index < MAX_AI_MESSAGES; index += 1) {
      await room.ask({ text: `q${String(index)}`, fileId: null, lines: null });
      await settle();
    }
    const chat = readAiMessages(roomDoc);
    expect(chat).toHaveLength(MAX_AI_MESSAGES);
    expect(chat.at(-1)?.[1].text).toHaveLength(MAX_AI_TEXT);
    const guestDoc = new Y.Doc();
    Y.applyUpdate(guestDoc, Y.encodeStateAsUpdate(roomDoc));
    guestDoc.getMap(ROOM_MAPS.ai).delete('state');
    guestDoc.getMap(ROOM_MAPS.aiChat).set('fake', { kind: 'reply' });
    Y.applyUpdate(roomDoc, Y.encodeStateAsUpdate(guestDoc));
    expect(readAiState(roomDoc)?.name).toBe('GPT (AI)');
    expect(roomDoc.getMap(ROOM_MAPS.aiChat).has('fake')).toBe(false);
    room.setPresence({
      user: { id: readAiState(roomDoc)?.aiId ?? '', name: 'GPT (AI)' },
      fileId: null,
      selections: [],
      visible: null,
      following: null,
      typingAt: null,
    });
    expect(readAiState(roomDoc)?.presence?.user.name).toBe('GPT (AI)');
    room.dispose();
    room.dispose();
    room.update({ direct: true });
  }, 30_000);

  it('answers comment requests through the same checks', () => {
    const { room } = setup();
    room.invite('GPT', 'GPT (AI)');
    expect(
      room.askFromComment('kofi', { text: 'why', fileId: 'file1', lines: null }, 'thread1'),
    ).toEqual({ ok: false, error: 'forbidden' });
    expect(
      room.askFromComment('ama', { text: 'why', fileId: 'file1', lines: null }, 'thread1').ok,
    ).toBe(true);
  });

  it('lets a guest ask through the host and see the answer', async () => {
    const { roomDoc, fake, room } = setup();
    room.invite('GPT', 'GPT (AI)');
    const guestDoc = new Y.Doc();
    const sync = (): void => {
      Y.applyUpdate(guestDoc, Y.encodeStateAsUpdate(roomDoc));
    };
    sync();
    const guestFake = fakeClient({ host: 'host', ama: 'editor' });
    const guest = new GuestAiRoom({
      roomId: 'room',
      roomDoc: guestDoc,
      client: guestFake.client,
      userId: 'ama',
      hostUserId: 'host',
    });
    let changes = 0;
    guest.onDidChange.on(() => {
      changes += 1;
    });
    expect(guest.userId).toBe('ama');
    expect(guest.canAsk()).toBe(true);
    const answer = guest.ask({ text: 'help', fileId: null, lines: null });
    const request = guestFake.sent[0];
    expect(request?.to).toBe('host');
    fake.onMessage.emit(message('ama', 'ai-ask', request?.payload ?? new Uint8Array()));
    await settle();
    const reply = fake.sent.find((item) => item.type === 'ai-result');
    guestFake.onMessage.emit(message('kofi', 'ai-result', reply?.payload ?? new Uint8Array()));
    guestFake.onMessage.emit(message('host', 'ai-result', new TextEncoder().encode('{}')));
    guestFake.onMessage.emit(message('host', 'ai-ask', reply?.payload ?? new Uint8Array()));
    guestFake.onMessage.emit(message('host', 'ai-result', reply?.payload ?? new Uint8Array()));
    await expect(answer).resolves.toMatchObject({ ok: true });
    sync();
    expect(changes).toBeGreaterThan(0);
    expect(guest.messages().map(([, item]) => item.text)).toEqual(['help', 'answer to help']);
    fake.onMessage.emit(message('ama', 'ai-ask', new TextEncoder().encode('{}')));
    fake.onMessage.emit(message('ama', 'debug-op', new Uint8Array()));
    const late = guest.ask({ text: 'again', fileId: null, lines: null });
    guest.dispose();
    guest.dispose();
    await expect(late).rejects.toThrow('The session ended');
    const timed = new GuestAiRoom({
      roomId: 'room',
      roomDoc: guestDoc,
      client: guestFake.client,
      userId: 'ama',
      hostUserId: 'host',
      timeoutMs: 5,
    });
    await expect(timed.ask({ text: 'x', fileId: null, lines: null })).rejects.toThrow(
      'did not answer',
    );
    timed.dispose();
  });

  it('proposes file changes that reviewers accept or decline', async () => {
    const { roomDoc, fake, room } = setup();
    expect(room.propose('a0', [{ kind: 'create', path: 'x.ts', to: null, content: '' }])).toEqual(
      [],
    );
    await expect(room.decide('nothing', true)).resolves.toEqual({ ok: false, error: 'no_ai' });
    room.invite('GPT', 'GPT (AI)');
    const ids = room.propose('a1', [
      { kind: 'create', path: 'new.ts', to: null, content: 'x' },
      { kind: 'rename', path: 'a.ts', to: 'b.ts', content: null },
      { kind: 'delete', path: 'old.ts', to: null, content: null },
      { kind: 'create', path: 'broken.ts', to: null, content: '' },
    ]);
    expect(ids).toHaveLength(4);
    expect([...readAiFiles(roomDoc).values()].map(describeFileChange)).toEqual([
      'create new.ts',
      'rename a.ts to b.ts',
      'delete old.ts',
      'create broken.ts',
    ]);
    expect(room.files().size).toBe(4);
    expect(room.canReview()).toBe(true);
    await expect(room.decide(ids[0] ?? '', true)).resolves.toMatchObject({ ok: true });
    await expect(room.decide(ids[0] ?? '', true)).resolves.toEqual({
      ok: false,
      error: 'not_found',
    });
    await expect(room.decide(ids[3] ?? '', true)).resolves.toEqual({
      ok: false,
      error: 'failed',
    });
    const reply = (from: string, requestId: string, id: string, accept: boolean) => {
      fake.onMessage.emit(
        message(from, 'ai-file', encodeFilePayload('ai-file', { requestId, id, accept })),
      );
    };
    reply('kofi', 'k1', ids[1] ?? '', true);
    writeSuggester(roomDoc, 'ama', { byRoom: false });
    reply('ama', 'a1', ids[1] ?? '', true);
    writeSuggester(roomDoc, 'ama', null);
    reply('ama', 'a2', ids[2] ?? '', false);
    fake.onMessage.emit(message('ama', 'ai-file', new TextEncoder().encode('{}')));
    await settle();
    const results = fake.sent
      .filter((item) => item.type === 'ai-result')
      .map((item) => decodeFilePayload('ai-result', item.payload));
    expect(results).toEqual([
      { requestId: 'k1', ok: false, error: 'forbidden' },
      { requestId: 'a1', ok: false, error: 'forbidden' },
      { requestId: 'a2', ok: true, askId: ids[2] },
    ]);
    expect(readAiFiles(roomDoc).size).toBe(1);
    const notices = readAiMessages(roomDoc)
      .filter(([, item]) => item.kind === 'notice')
      .map(([, item]) => item.text);
    expect(notices).toEqual([
      'Host accepted: create new.ts.',
      'Could not create broken.ts: disk full',
      'Name ama declined: delete old.ts.',
    ]);
    room.setHandler(null);
    await expect(room.decide(ids[1] ?? '', true)).resolves.toEqual({
      ok: false,
      error: 'failed',
    });
    const many = Array.from({ length: MAX_AI_FILE_CHANGES + 5 }, (_, index) => ({
      kind: 'delete' as const,
      path: `f${String(index)}.ts`,
      to: null,
      content: null,
    }));
    expect(room.propose('a2', many)).toHaveLength(MAX_AI_FILE_CHANGES);
    room.remove();
    expect(readAiFiles(roomDoc).size).toBe(0);
  });

  it('sends file decisions from a guest to the host', async () => {
    const roomDoc = new Y.Doc();
    const guestFake = fakeClient({ host: 'host', ama: 'editor' });
    const guest = new GuestAiRoom({
      roomId: 'room',
      roomDoc,
      client: guestFake.client,
      userId: 'ama',
      hostUserId: 'host',
      newId: () => 'req',
    });
    expect(guest.canReview()).toBe(false);
    expect(guest.files().size).toBe(0);
    const decision = guest.decide('change1', false);
    const sent = guestFake.sent[0];
    expect(sent?.type).toBe('ai-file');
    expect(decodeFilePayload('ai-file', sent?.payload ?? new Uint8Array())).toEqual({
      requestId: 'req',
      id: 'change1',
      accept: false,
    });
    guestFake.onMessage.emit(
      message(
        'host',
        'ai-result',
        encodeFilePayload('ai-result', { requestId: 'req', ok: true, askId: 'change1' }),
      ),
    );
    await expect(decision).resolves.toEqual({ ok: true, askId: 'change1' });
    guest.dispose();
  });
});
