import {
  decodeControlBody,
  decodeEnvelope,
  encodeControlEnvelope,
  generateRoomKey,
  initCrypto,
  openEnvelope,
  sealEnvelope,
  SERVER_ID,
  type ControlBody,
  type Envelope,
  type Role,
  type ServerControlType,
} from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import type { RelaySocketHandlers } from '../src/relaySocket.js';
import {
  RoomClient,
  RoomClientError,
  type ReceivedMessage,
  type RoomClientOptions,
} from '../src/roomClient.js';
import { StepScheduler } from './support.js';

const ROOM = 'room';
const ME = 'alice';

class FakeSocket {
  readonly sent: Uint8Array[] = [];
  handlers: RelaySocketHandlers | null = null;
  closed = false;

  readonly connect = (_url: string, handlers: RelaySocketHandlers) => {
    this.handlers = handlers;
    return {
      send: (bytes: Uint8Array) => {
        this.sent.push(bytes);
      },
      close: () => {
        this.closed = true;
      },
    };
  };

  deliver(bytes: Uint8Array): void {
    this.handlers?.onMessage(bytes);
  }

  sentEnvelopes(): Envelope[] {
    return this.sent.map((bytes) => {
      const result = decodeEnvelope(bytes);
      if (!result.ok) {
        throw new Error(result.reason);
      }
      return result.envelope;
    });
  }
}

function control<T extends ServerControlType>(
  type: T,
  body: ControlBody<T>,
  overrides: { from?: string; to?: string; roomId?: string } = {},
): Uint8Array {
  return encodeControlEnvelope({
    type,
    roomId: overrides.roomId ?? ROOM,
    from: overrides.from ?? SERVER_ID,
    to: overrides.to ?? ME,
    seq: 0,
    body,
  });
}

let key: Uint8Array;

const CREDENTIALS = {
  token: 'session-token',
  credential: { kind: 'invite', inviteToken: 'invite-token' },
} as const;

type Member = readonly [string, Role];

const PROFILE = { name: 'Someone', github: null };

beforeAll(async () => {
  await initCrypto();
  key = generateRoomKey();
});

async function connected(
  participants: readonly Member[] = [
    [ME, 'editor'],
    ['bob', 'host'],
  ],
  role: Role = 'editor',
  extra: Partial<RoomClientOptions> = {},
) {
  const socket = new FakeSocket();
  const scheduler = new StepScheduler();
  const client = new RoomClient({
    url: 'ws://relay',
    roomId: ROOM,
    userId: ME,
    key,
    clientVersion: 'test',
    ...CREDENTIALS,
    connect: socket.connect,
    scheduler,
    ...extra,
  });
  const messages: ReceivedMessage[] = [];
  client.onMessage.on((message) => messages.push(message));
  const pending = client.connect();
  socket.handlers?.onOpen();
  socket.deliver(
    control('welcome', {
      role,
      participants: participants.map(([userId, memberRole]) => ({
        userId,
        role: memberRole,
        profile: { name: userId.toUpperCase(), github: null },
      })),
    }),
  );
  await pending;
  return { socket, client, messages, scheduler };
}

function fromPeer(fields: {
  type?: 'doc-update' | 'sync-step1' | 'sync-step2' | 'awareness';
  from?: string;
  to?: string;
  seq?: number;
  docId?: string;
  roomKey?: Uint8Array;
}) {
  return sealEnvelope(fields.roomKey ?? key, {
    type: fields.type ?? 'doc-update',
    roomId: ROOM,
    docId: fields.docId ?? 'file',
    from: fields.from ?? 'bob',
    ...(fields.to === undefined ? {} : { to: fields.to }),
    seq: fields.seq ?? 1,
    payload: new Uint8Array([42]),
  });
}

describe('RoomClient connecting', () => {
  it('says hello once the socket opens and joins on welcome', async () => {
    const { socket, client } = await connected();

    const [hello] = socket.sentEnvelopes();
    expect(hello?.type).toBe('hello');
    expect(hello?.from).toBe(ME);
    expect(hello && decodeControlBody('hello', hello.body)).toMatchObject(CREDENTIALS);
    expect(client.isOpen).toBe(true);
    expect([...client.participants]).toEqual(['bob']);
    expect(client.role).toBe('editor');
    expect(client.roleOf('bob')).toBe('host');
    expect(client.roleOf(ME)).toBe('editor');
    expect(client.roleOf('nobody')).toBeNull();
    expect(client.profileOf('bob')).toEqual({ name: 'BOB', github: null });
    expect(client.profileOf(ME)).toEqual({ name: 'ALICE', github: null });
  });

  it('fails when the relay closes before welcoming', async () => {
    const socket = new FakeSocket();
    const pending = new RoomClient({
      url: 'ws://relay',
      roomId: ROOM,
      userId: ME,
      key,
      clientVersion: 'test',
      ...CREDENTIALS,
      connect: socket.connect,
      scheduler: new StepScheduler(),
    }).connect();
    socket.handlers?.onClose(4409, 'duplicate_user');

    await expect(pending).rejects.toMatchObject({
      name: 'RoomClientError',
      close: { code: 4409, reason: 'duplicate_user' },
    });
  });

  it('gives up when no welcome arrives in time', async () => {
    const socket = new FakeSocket();
    const scheduler = new StepScheduler();
    const pending = new RoomClient({
      url: 'ws://relay',
      roomId: ROOM,
      userId: ME,
      key,
      clientVersion: 'test',
      ...CREDENTIALS,
      connect: socket.connect,
      scheduler,
      welcomeTimeoutMs: 500,
    }).connect();
    expect(scheduler.lastDelay).toBe(500);
    scheduler.runAll();

    await expect(pending).rejects.toBeInstanceOf(RoomClientError);
    expect(socket.closed).toBe(true);
  });

  it('connects only once', async () => {
    const { client } = await connected();

    await expect(client.connect()).rejects.toThrow('connects only once');
  });
});

describe('RoomClient sending', () => {
  it('seals payloads with increasing sequence numbers', async () => {
    const { socket, client } = await connected();
    client.send('doc-update', 'file', new Uint8Array([1, 2]));
    client.send('sync-step2', 'file', new Uint8Array([3]), 'bob');

    const [, first, second] = socket.sentEnvelopes();
    expect(first?.seq).toBe(1);
    expect(second?.seq).toBe(2);
    expect(second?.to).toBe('bob');
    expect(first && openEnvelope(key, first)).toEqual(new Uint8Array([1, 2]));
  });

  it('sends nothing after closing', async () => {
    const { socket, client } = await connected();
    client.close();
    client.send('doc-update', 'file', new Uint8Array([1]));

    expect(socket.sent).toHaveLength(1);
    expect(socket.closed).toBe(true);
  });
});

describe('RoomClient receiving', () => {
  it('delivers decrypted messages from participants', async () => {
    const { socket, messages } = await connected();
    socket.deliver(fromPeer({}));

    socket.deliver(fromPeer({ seq: 2, to: ME }));

    expect(messages).toEqual([
      {
        type: 'doc-update',
        docId: 'file',
        from: 'bob',
        directed: false,
        payload: new Uint8Array([42]),
      },
      {
        type: 'doc-update',
        docId: 'file',
        from: 'bob',
        directed: true,
        payload: new Uint8Array([42]),
      },
    ]);
  });

  it.each([
    ['a non-participant', { from: 'mallory' }],
    ['another recipient', { to: 'carol' }],
    ['another room key', { roomKey: new Uint8Array(32) }],
  ])('drops messages from %s', async (_label, fields) => {
    const { socket, messages, client } = await connected();
    socket.deliver(fromPeer(fields));

    expect(messages).toEqual([]);
    expect(client.dropped).toBe(1);
  });

  it('drops replayed messages', async () => {
    const { socket, messages, client } = await connected();
    const frame = fromPeer({ seq: 5 });
    socket.deliver(frame);
    socket.deliver(frame);
    socket.deliver(fromPeer({ seq: 3 }));

    expect(messages).toHaveLength(1);
    expect(client.dropped).toBe(2);
  });

  it('accepts a fresh sequence after a participant rejoins', async () => {
    const { socket, messages } = await connected();
    socket.deliver(fromPeer({ seq: 9 }));
    socket.deliver(control('participant-left', { userId: 'bob' }));
    socket.deliver(
      control('participant-joined', { userId: 'bob', role: 'editor', profile: PROFILE }),
    );
    socket.deliver(fromPeer({ seq: 1 }));

    expect(messages).toHaveLength(2);
  });

  it.each([
    ['garbage', () => new Uint8Array([7, 7])],
    [
      'control from a participant',
      () =>
        control(
          'participant-joined',
          { userId: 'eve', role: 'editor', profile: PROFILE },
          { from: 'bob' },
        ),
    ],
    [
      'control for someone else',
      () =>
        control(
          'participant-joined',
          { userId: 'eve', role: 'editor', profile: PROFILE },
          { to: 'bob' },
        ),
    ],
    [
      'another room',
      () =>
        control(
          'participant-joined',
          { userId: 'eve', role: 'editor', profile: PROFILE },
          { roomId: 'other' },
        ),
    ],
    [
      'a second welcome',
      () =>
        control('welcome', {
          role: 'host',
          participants: [{ userId: 'mallory', role: 'host', profile: PROFILE }],
        }),
    ],
    [
      'a join notice about ourselves',
      () => control('participant-joined', { userId: ME, role: 'editor', profile: PROFILE }),
    ],
    ['a leave notice about a stranger', () => control('participant-left', { userId: 'zed' })],
  ])('drops %s', async (_label, frame) => {
    const { socket, client } = await connected();
    socket.deliver(frame());

    expect(client.dropped).toBe(1);
    expect([...client.participants]).toEqual(['bob']);
  });

  it('tracks participants joining and leaving', async () => {
    const { socket, client } = await connected();
    const joined: string[] = [];
    const left: string[] = [];
    client.onParticipantJoined.on((userId) => joined.push(userId));
    client.onParticipantLeft.on((userId) => left.push(userId));
    socket.deliver(
      control('participant-joined', {
        userId: 'carol',
        role: 'viewer',
        profile: {
          name: 'Carol',
          github: { login: 'carol', avatarUrl: 'https://a.example.com/c' },
        },
      }),
    );
    socket.deliver(control('participant-left', { userId: 'bob' }));

    expect(joined).toEqual(['carol']);
    expect(left).toEqual(['bob']);
    expect([...client.participants]).toEqual(['carol']);
    expect(client.roleOf('carol')).toBe('viewer');
    expect(client.profileOf('carol')?.github?.login).toBe('carol');
    expect(client.profileOf('bob')).toBeNull();
  });

  it('reports when the connection closes and reconnection is off', async () => {
    const { socket, client } = await connected(undefined, undefined, { reconnect: false });
    const closes: { code: number; reason: string }[] = [];
    client.onClose.on((info) => closes.push(info));
    socket.handlers?.onClose(1006, 'network_lost');
    socket.deliver(fromPeer({}));

    expect(closes).toEqual([{ code: 1006, reason: 'network_lost' }]);
    expect(client.isOpen).toBe(false);
    expect([...client.participants]).toEqual([]);
  });
});

describe('RoomClient approval and roles', () => {
  function waiting() {
    const socket = new FakeSocket();
    const scheduler = new StepScheduler();
    const client = new RoomClient({
      url: 'ws://relay',
      roomId: ROOM,
      userId: ME,
      key,
      clientVersion: 'test',
      ...CREDENTIALS,
      connect: socket.connect,
      scheduler,
      welcomeTimeoutMs: 500,
    });
    const pending = client.connect();
    socket.handlers?.onOpen();
    return { socket, scheduler, client, pending };
  }

  it('waits for the host while a join request is pending', async () => {
    const { socket, scheduler, client, pending } = waiting();
    const waits: number[] = [];
    client.onPending.on((timeoutMs) => waits.push(timeoutMs));
    socket.deliver(control('join-pending', { timeoutMs: 60_000 }));

    expect(waits).toEqual([60_000]);
    expect(scheduler.lastDelay).toBe(60_500);
    socket.deliver(
      control('welcome', {
        role: 'viewer',
        participants: [{ userId: 'bob', role: 'host', profile: PROFILE }],
      }),
    );
    await pending;
    expect(client.role).toBe('viewer');
  });

  it('fails with the close reason when the host declines', async () => {
    const { socket, pending } = waiting();
    socket.deliver(control('join-pending', { timeoutMs: 60_000 }));
    socket.handlers?.onClose(4402, 'declined');

    await expect(pending).rejects.toMatchObject({ close: { code: 4402 } });
  });

  it('treats a goodbye from the relay as the close, even if the close frame never arrives', async () => {
    const { socket, pending } = waiting();
    socket.deliver(control('join-pending', { timeoutMs: 60_000 }));
    socket.deliver(control('goodbye', { code: 4402, reason: 'declined' }));

    await expect(pending).rejects.toMatchObject({ close: { code: 4402, reason: 'declined' } });
    expect(socket.closed).toBe(true);
  });

  it('ends an open session on goodbye without reconnecting, and ignores goodbyes from peers', async () => {
    const { socket, client } = await connected();
    const ended: number[] = [];
    client.onClose.on((info) => ended.push(info.code));
    socket.deliver(control('goodbye', { code: 4409, reason: 'duplicateUser' }, { from: 'bob' }));
    expect(ended).toEqual([]);
    socket.deliver(control('goodbye', { code: 4409, reason: 'duplicateUser' }));
    expect(ended).toEqual([4409]);
    expect(client.isOpen).toBe(false);
  });

  it('passes join requests and cancellations to the host only', async () => {
    const asHost = await connected([[ME, 'host']], 'host');
    const asGuest = await connected();
    const requests: string[] = [];
    const cancelled: string[] = [];
    for (const { client } of [asHost, asGuest]) {
      client.onJoinRequest.on((request) => requests.push(request.userId));
      client.onJoinCancelled.on((userId) => cancelled.push(userId));
    }
    const request = control('join-request', {
      userId: 'eve',
      profile: { name: 'Eve', github: null },
    });
    const cancel = control('join-cancelled', { userId: 'eve' });
    for (const { socket } of [asHost, asGuest]) {
      socket.deliver(request);
      socket.deliver(cancel);
    }

    expect(requests).toEqual(['eve']);
    expect(cancelled).toEqual(['eve']);
    expect(asGuest.client.dropped).toBe(2);
  });

  it('follows role changes for itself and others', async () => {
    const { socket, client } = await connected([
      [ME, 'editor'],
      ['bob', 'host'],
      ['carol', 'editor'],
    ]);
    const changes: string[] = [];
    client.onRoleChanged.on((change) => changes.push(`${change.userId}:${change.role}`));
    socket.deliver(control('role-changed', { userId: ME, role: 'viewer' }));
    socket.deliver(control('role-changed', { userId: 'carol', role: 'viewer' }));
    socket.deliver(control('role-changed', { userId: 'zed', role: 'viewer' }));

    expect(changes).toEqual([`${ME}:viewer`, 'carol:viewer']);
    expect(client.role).toBe('viewer');
    expect(client.roleOf('carol')).toBe('viewer');
    expect(client.dropped).toBe(1);
  });

  it('passes stored documents from the relay to listeners', async () => {
    const { socket, client } = await connected();
    const stored: string[] = [];
    client.onStoredDoc.on((body) => stored.push(`${body.docId}:${String(body.updates.length)}`));
    const body = {
      docId: 'file',
      available: true,
      snapshotSeq: 3,
      snapshot: 'abc',
      updates: [{ seq: 4, envelope: 'def' }],
      done: true,
    };
    socket.deliver(control('store-doc', body));
    socket.deliver(
      encodeControlEnvelope({
        type: 'store-doc',
        roomId: ROOM,
        from: SERVER_ID,
        to: ME,
        seq: 0,
        body: { ...body, docId: 'other' },
      }).map((byte, index, all) => (index === all.length - 2 ? 0 : byte)),
    );

    expect(stored).toEqual(['file:1']);
    expect(client.dropped).toBe(1);
  });

  it('drops stored documents before the session opens', () => {
    const socket = new FakeSocket();
    const client = new RoomClient({
      url: 'ws://relay',
      roomId: ROOM,
      userId: ME,
      key,
      clientVersion: 'test',
      ...CREDENTIALS,
      connect: socket.connect,
      scheduler: new StepScheduler(),
    });
    const stored: unknown[] = [];
    client.onStoredDoc.on((body) => stored.push(body));
    void client.connect().catch(() => undefined);
    socket.handlers?.onOpen();
    socket.deliver(
      control('store-doc', {
        docId: 'file',
        available: false,
        snapshotSeq: 0,
        snapshot: null,
        updates: [],
        done: true,
      }),
    );
    expect(stored).toEqual([]);
    expect(client.dropped).toBe(1);
    client.close();
  });

  it('ignores edits and sync answers from viewers', async () => {
    const { socket, messages } = await connected([
      [ME, 'host'],
      ['bob', 'viewer'],
    ]);
    socket.deliver(fromPeer({ type: 'doc-update', seq: 1 }));
    socket.deliver(fromPeer({ type: 'sync-step2', seq: 2 }));
    socket.deliver(fromPeer({ type: 'sync-step1', seq: 3 }));
    socket.deliver(fromPeer({ type: 'awareness', seq: 4 }));

    expect(messages.map((message) => message.type)).toEqual(['sync-step1', 'awareness']);
  });

  it('sends host controls once open, and nothing after closing', async () => {
    const { socket, client } = await connected([[ME, 'host']], 'host');
    client.sendControl('join-decision', { userId: 'eve', accept: true, role: 'viewer' });
    client.sendControl('remove', { userId: 'eve' });
    client.close();
    client.sendControl('role-set', { userId: 'eve', role: 'editor' });

    const sent = socket.sentEnvelopes();
    expect(sent.map((envelope) => envelope.type)).toEqual(['hello', 'join-decision', 'remove']);
    expect(sent[1]?.nonce).toHaveLength(0);
    expect(sent[1] && decodeControlBody('join-decision', sent[1].body)).toEqual({
      userId: 'eve',
      accept: true,
      role: 'viewer',
    });
  });
});
