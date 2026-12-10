import {
  AI_MESSAGE_TYPES,
  CLOSE_CODES,
  decodeControlBody,
  decodeEnvelope,
  encodeControlEnvelope,
  encodeEnvelope,
  SERVER_ID,
  type ControlBody,
  type Envelope,
  type ServerControlType,
} from '@coedit/protocol';
import { describe, expect, it } from 'vitest';
import { controlFrame, dataFrame, helloFrame, SECRET_MARKER } from './support/frames.js';
import { FakePeer, routerFixture, type Client } from './support/routerFixture.js';

const HOST = { name: 'Host', github: null };

function bodyOf<T extends ServerControlType>(
  envelopes: readonly Envelope[],
  type: T,
): ControlBody<T> | null {
  const envelope = envelopes.find((candidate) => candidate.type === type);
  return envelope === undefined ? null : decodeControlBody(type, envelope.body);
}

async function hostedRoom() {
  const fixture = await routerFixture();
  const { room, client: host } = fixture.host();
  const approve = (name: string, role: 'editor' | 'viewer' = 'editor'): Client => {
    const guest = fixture.invite(room, fixture.user(name));
    host.connection.receive(
      controlFrame(room.roomId, host.user.userId, 'join-decision', {
        userId: guest.user.userId,
        accept: true,
        role,
      }),
    );
    return guest;
  };
  return { ...fixture, room, host, approve };
}

describe('RoomRouter host admission', () => {
  it('welcomes the host with its room token', async () => {
    const { host } = await hostedRoom();

    expect(host.connection.joined).toBe(true);
    expect(bodyOf(host.peer.envelopes(), 'welcome')).toEqual({
      role: 'host',
      participants: [{ userId: host.user.userId, role: 'host', profile: HOST }],
    });
  });

  it('refuses a wrong host token', async () => {
    const { room, user, connect } = await hostedRoom();
    const intruder = connect(room.roomId, user('Mallory'), { kind: 'host', hostToken: 'guess' });

    expect(intruder.peer.closed?.code).toBe(CLOSE_CODES.unauthorized);
  });

  it('refuses the real host token presented by another user', async () => {
    const { room, user, connect } = await hostedRoom();
    const intruder = connect(room.roomId, user('Mallory'), {
      kind: 'host',
      hostToken: room.hostToken,
    });

    expect(intruder.peer.closed?.code).toBe(CLOSE_CODES.unauthorized);
  });

  it('refuses unknown rooms', async () => {
    const { user, connect } = await hostedRoom();
    const lost = connect('no-such-room', user('Lost'), { kind: 'invite', inviteToken: 'x' });

    expect(lost.peer.closed?.code).toBe(CLOSE_CODES.roomNotFound);
  });
});

describe('RoomRouter authentication', () => {
  it.each([
    ['a forged token', (token: string) => `${token}x`],
    ['an empty signature', (token: string) => `${token.split('.')[0] ?? ''}.`],
    ['garbage', () => 'not-a-token'],
  ])('refuses %s', async (_label, mangle) => {
    const { room, user, router } = await hostedRoom();
    const guest = user('Guest');
    const peer = new FakePeer();
    router.connect(peer).receive(
      helloFrame({
        roomId: room.roomId,
        userId: guest.userId,
        token: mangle(guest.token),
        credential: { kind: 'invite', inviteToken: room.invite.inviteToken },
      }),
    );

    expect(peer.closed?.code).toBe(CLOSE_CODES.unauthorized);
  });

  it('refuses a valid token used under another user id', async () => {
    const { room, user, router, host } = await hostedRoom();
    const guest = user('Guest');
    const peer = new FakePeer();
    router.connect(peer).receive(
      helloFrame({
        roomId: room.roomId,
        userId: host.user.userId,
        token: guest.token,
        credential: { kind: 'invite', inviteToken: room.invite.inviteToken },
      }),
    );

    expect(peer.closed?.code).toBe(CLOSE_CODES.unauthorized);
  });
});

describe('RoomRouter guest approval', () => {
  it('holds a guest until the host decides and shows the host who is asking', async () => {
    const { room, host, invite, user } = await hostedRoom();
    host.peer.clear();
    const guest = invite(room, user('Ada'));

    expect(guest.connection.joined).toBe(false);
    expect(guest.peer.types()).toEqual(['join-pending']);
    expect(bodyOf(host.peer.envelopes(), 'join-request')).toEqual({
      userId: guest.user.userId,
      profile: { name: 'Ada', github: null },
    });
  });

  it('never forwards frames from a guest who is waiting', async () => {
    const { room, host, invite, user, router } = await hostedRoom();
    const guest = invite(room, user('Ada'));
    host.peer.clear();
    guest.connection.receive(
      dataFrame({ roomId: room.roomId, from: guest.user.userId, docId: 'd' }),
    );

    expect(host.peer.received).toEqual([]);
    expect(router.stats.dropped).toBe(1);
  });

  it('admits an approved guest with the chosen role', async () => {
    const { host, approve } = await hostedRoom();
    host.peer.clear();
    const guest = approve('Ada', 'viewer');

    expect(guest.connection.joined).toBe(true);
    expect(bodyOf(guest.peer.envelopes(), 'welcome')).toEqual({
      role: 'viewer',
      participants: [
        { userId: host.user.userId, role: 'host', profile: HOST },
        { userId: guest.user.userId, role: 'viewer', profile: { name: 'Ada', github: null } },
      ],
    });
    expect(bodyOf(host.peer.envelopes(), 'participant-joined')).toEqual({
      userId: guest.user.userId,
      role: 'viewer',
      profile: { name: 'Ada', github: null },
    });
  });

  it('closes a declined guest', async () => {
    const { room, host, invite, user } = await hostedRoom();
    const guest = invite(room, user('Ada'));
    host.connection.receive(
      controlFrame(room.roomId, host.user.userId, 'join-decision', {
        userId: guest.user.userId,
        accept: false,
        role: 'editor',
      }),
    );

    expect(guest.peer.closed?.code).toBe(CLOSE_CODES.declined);
    expect(guest.connection.joined).toBe(false);
  });

  it('lets an approved guest reconnect without asking again', async () => {
    const { room, approve, invite } = await hostedRoom();
    const first = approve('Ada', 'viewer');
    first.connection.disconnect();
    const again = invite(room, first.user);

    expect(again.connection.joined).toBe(true);
    expect(bodyOf(again.peer.envelopes(), 'welcome')?.role).toBe('viewer');
  });

  it('never lets a guest approve anyone', async () => {
    const { room, approve, invite, user, host } = await hostedRoom();
    const editor = approve('Ed');
    const waiting = invite(room, user('Ada'));
    editor.connection.receive(
      controlFrame(room.roomId, editor.user.userId, 'join-decision', {
        userId: waiting.user.userId,
        accept: true,
        role: 'editor',
      }),
    );

    expect(waiting.connection.joined).toBe(false);
    expect(host.connection.joined).toBe(true);
  });

  it('times out a request the host never answers and tells the host', async () => {
    const { room, host, invite, user, fireTimers } = await hostedRoom();
    const guest = invite(room, user('Ada'));
    host.peer.clear();
    fireTimers();

    expect(guest.peer.closed?.code).toBe(CLOSE_CODES.approvalTimeout);
    expect(bodyOf(host.peer.envelopes(), 'join-cancelled')).toEqual({ userId: guest.user.userId });
  });

  it('tells the host when a waiting guest gives up', async () => {
    const { room, host, invite, user, router } = await hostedRoom();
    const guest = invite(room, user('Ada'));
    host.peer.clear();
    guest.connection.disconnect();

    expect(host.peer.types()).toEqual(['join-cancelled']);
    expect(router.pendingOf(room.roomId)).toEqual([]);
  });

  it('refuses guests while the host is offline, and closes waiting guests when the host leaves', async () => {
    const { room, host, invite, user } = await hostedRoom();
    const waiting = invite(room, user('Ada'));
    host.connection.disconnect();
    const late = invite(room, user('Bea'));

    expect(waiting.peer.closed?.code).toBe(CLOSE_CODES.hostOffline);
    expect(late.peer.closed?.code).toBe(CLOSE_CODES.hostOffline);
  });

  it.each([
    ['an unknown invite', 'nope'],
    ['an empty-looking invite', '-'],
  ])('refuses %s', async (_label, inviteToken) => {
    const { room, user, connect } = await hostedRoom();
    const guest = connect(room.roomId, user('Ada'), { kind: 'invite', inviteToken });

    expect(guest.peer.closed?.code).toBe(CLOSE_CODES.unauthorized);
  });

  it('refuses a revoked invite to newcomers but lets approved guests reconnect', async () => {
    const { room, directory, invite, user, approve } = await hostedRoom();
    const member = approve('Ada');
    member.connection.disconnect();
    directory.revokeInvite(room.roomId, room.invite.inviteId);

    expect(invite(room, user('Bea')).peer.closed?.code).toBe(CLOSE_CODES.unauthorized);
    expect(invite(room, member.user).connection.joined).toBe(true);
  });

  it('rate limits join requests per device and per address', async () => {
    const fixture = await routerFixture({ joinsPerMinute: 2 });
    const { room } = fixture.host();
    const ada = fixture.user('Ada');
    const first = fixture.invite(room, ada, '10.0.0.9');
    first.connection.disconnect();
    const second = fixture.invite(room, ada, '10.0.0.9');
    second.connection.disconnect();

    expect(fixture.invite(room, ada, '10.0.0.10').peer.closed?.code).toBe(CLOSE_CODES.rateLimited);
    expect(fixture.invite(room, fixture.user('Bea'), '10.0.0.9').peer.closed?.code).toBe(
      CLOSE_CODES.rateLimited,
    );
  });
});

describe('RoomRouter roles', () => {
  it('drops edits and sync answers from viewers but forwards their requests and presence', async () => {
    const { room, host, approve, router } = await hostedRoom();
    const viewer = approve('Vi', 'viewer');
    host.peer.clear();
    const from = viewer.user.userId;
    for (const type of [
      'doc-update',
      'sync-step2',
      'save',
      'fs-op',
      'sync-step1',
      'awareness',
      'doc-open',
      'blob-read',
    ] as const) {
      viewer.connection.receive(dataFrame({ roomId: room.roomId, from, docId: 'd', type }));
    }

    expect(host.peer.types()).toEqual(['sync-step1', 'awareness', 'doc-open', 'blob-read']);
    expect(router.stats.dropped).toBe(4);
  });

  it('lets the host promote a viewer and tells everyone', async () => {
    const { room, host, approve } = await hostedRoom();
    const viewer = approve('Vi', 'viewer');
    const editor = approve('Ed');
    host.peer.clear();
    editor.peer.clear();
    host.connection.receive(
      controlFrame(room.roomId, host.user.userId, 'role-set', {
        userId: viewer.user.userId,
        role: 'editor',
      }),
    );
    viewer.connection.receive(
      dataFrame({ roomId: room.roomId, from: viewer.user.userId, docId: 'd' }),
    );

    const change = { userId: viewer.user.userId, role: 'editor' };
    expect(bodyOf(editor.peer.envelopes(), 'role-changed')).toEqual(change);
    expect(bodyOf(viewer.peer.envelopes(), 'role-changed')).toEqual(change);
    expect(host.peer.types()).toEqual(['role-changed', 'doc-update']);
  });

  it('ignores role changes from guests and for the host', async () => {
    const { room, host, approve, router } = await hostedRoom();
    const editor = approve('Ed');
    editor.connection.receive(
      controlFrame(room.roomId, editor.user.userId, 'role-set', {
        userId: editor.user.userId,
        role: 'editor',
      }),
    );
    host.connection.receive(
      controlFrame(room.roomId, host.user.userId, 'role-set', {
        userId: host.user.userId,
        role: 'viewer',
      }),
    );

    expect(router.stats.dropped).toBe(2);
  });

  it('removes a participant and refuses them afterwards', async () => {
    const { room, host, approve, invite } = await hostedRoom();
    const guest = approve('Ada');
    host.peer.clear();
    host.connection.receive(
      controlFrame(room.roomId, host.user.userId, 'remove', { userId: guest.user.userId }),
    );

    expect(guest.peer.closed?.code).toBe(CLOSE_CODES.removed);
    expect(host.peer.types()).toEqual(['participant-left']);
    expect(invite(room, guest.user).peer.closed?.code).toBe(CLOSE_CODES.removed);
  });

  it('ends a room by closing everyone', async () => {
    const { room, host, approve, invite, user, router } = await hostedRoom();
    const guest = approve('Ada');
    const waiting = invite(room, user('Bea'));
    router.endRoom(room.roomId);

    for (const client of [host, guest, waiting]) {
      expect(client.peer.closed?.code).toBe(CLOSE_CODES.roomEnded);
    }
    expect(router.participantsOf(room.roomId)).toEqual([]);
  });
});

describe('RoomRouter hello validation', () => {
  it.each([
    ['garbage bytes', new Uint8Array([1, 2, 3])],
    ['a data frame instead of hello', dataFrame({ roomId: 'room', from: 'alice', docId: 'd' })],
    [
      'a hello claiming to be the server',
      encodeControlEnvelope({
        type: 'hello',
        roomId: 'room',
        from: SERVER_ID,
        seq: 0,
        body: {
          protocolVersion: 1,
          clientVersion: 'x',
          token: 't',
          credential: { kind: 'invite', inviteToken: 'i' },
        },
      }),
    ],
  ])('closes the connection on %s', async (_label, frame) => {
    const { router } = await routerFixture();
    const peer = new FakePeer();
    const connection = router.connect(peer);
    connection.receive(frame);

    expect(peer.closed?.code).toBe(CLOSE_CODES.invalidHello);
    expect(connection.joined).toBe(false);
  });

  it('closes the connection on a hello with an invalid body', async () => {
    const { router, room, host } = await hostedRoom();
    const peer = new FakePeer();
    const decoded = decodeEnvelope(
      helloFrame({
        roomId: room.roomId,
        userId: host.user.userId,
        token: host.user.token,
        credential: { kind: 'host', hostToken: room.hostToken },
      }),
    );
    if (!decoded.ok) {
      throw new Error('fixture');
    }
    router
      .connect(peer)
      .receive(encodeEnvelope({ ...decoded.envelope, body: new Uint8Array([123]) }));

    expect(peer.closed?.code).toBe(CLOSE_CODES.invalidHello);
  });

  it('refuses a client speaking another protocol version', async () => {
    const { router, room, user } = await hostedRoom();
    const guest = user('Ada');
    const peer = new FakePeer();
    router.connect(peer).receive(
      helloFrame({
        roomId: room.roomId,
        userId: guest.userId,
        token: guest.token,
        credential: { kind: 'invite', inviteToken: room.invite.inviteToken },
        protocolVersion: 99,
      }),
    );

    expect(peer.closed?.code).toBe(CLOSE_CODES.unsupportedProtocol);
  });

  it('replaces an earlier connection of the same user without dropping anyone else', async () => {
    const { room, host, connect, approve, invite, user } = await hostedRoom();
    const guest = approve('Ada');
    const waiting = invite(room, user('Bea'));
    guest.peer.clear();
    const second = connect(room.roomId, host.user, { kind: 'host', hostToken: room.hostToken });

    expect(second.connection.joined).toBe(true);
    expect(host.peer.closed?.code).toBe(CLOSE_CODES.duplicateUser);
    host.connection.disconnect();
    expect(guest.peer.closed).toBeNull();
    expect(waiting.peer.closed).toBeNull();
    expect(guest.peer.types()).toEqual(['participant-joined']);
  });

  it('replaces a guest still waiting for approval', async () => {
    const { room, host, invite, user } = await hostedRoom();
    const ada = user('Ada');
    const first = invite(room, ada);
    host.peer.clear();
    const again = invite(room, ada);

    expect(first.peer.closed?.code).toBe(CLOSE_CODES.duplicateUser);
    expect(again.peer.closed).toBeNull();
    expect(host.peer.types()).toEqual(['join-cancelled', 'join-request']);
  });

  it('refuses joins beyond the participant limit, counting waiting guests', async () => {
    const fixture = await routerFixture({ maxParticipants: 2 });
    const { room } = fixture.host();
    fixture.invite(room, fixture.user('Ada'));

    expect(fixture.invite(room, fixture.user('Bea')).peer.closed?.code).toBe(CLOSE_CODES.roomFull);
  });
});

describe('RoomRouter routing', () => {
  async function threeMembers() {
    const context = await hostedRoom();
    const bob = context.approve('Bob');
    const carol = context.approve('Carol');
    for (const member of [context.host, bob, carol]) {
      member.peer.clear();
    }
    return { ...context, alice: context.host, bob, carol };
  }

  it('broadcasts a frame unchanged to everyone except the sender', async () => {
    const { alice, bob, carol, router, room } = await threeMembers();
    const frame = dataFrame({ roomId: room.roomId, from: alice.user.userId, docId: 'file' });
    alice.connection.receive(frame);

    expect(alice.peer.received).toEqual([]);
    expect(bob.peer.received).toEqual([frame]);
    expect(carol.peer.received).toEqual([frame]);
    expect(router.stats.forwarded).toBe(2);
  });

  it('delivers a directed frame only to its recipient', async () => {
    const { alice, bob, carol, room } = await threeMembers();
    alice.connection.receive(
      dataFrame({
        roomId: room.roomId,
        from: alice.user.userId,
        to: carol.user.userId,
        docId: 'f',
      }),
    );

    expect(bob.peer.received).toEqual([]);
    expect(carol.peer.received).toHaveLength(1);
  });

  it.each([
    ['a spoofed sender', { from: 'bob' }],
    ['another room', { roomId: 'other' }],
    ['a missing doc id', { docId: undefined }],
    ['a missing nonce', { nonceBytes: 0 }],
    ['an unknown recipient', { to: 'zed' }],
  ])('drops a frame with %s', async (_label, change) => {
    const { alice, bob, carol, router, room } = await threeMembers();
    const base = { roomId: room.roomId, from: alice.user.userId, docId: 'f' };
    const fields = Object.fromEntries(
      Object.entries({ ...base, ...change }).filter(([, value]) => value !== undefined),
    ) as unknown as Parameters<typeof dataFrame>[0];
    alice.connection.receive(dataFrame(fields));

    expect(bob.peer.received).toEqual([]);
    expect(carol.peer.received).toEqual([]);
    expect(router.stats.dropped).toBe(1);
  });

  it('drops a frame addressed to the sender', async () => {
    const { alice, router, room } = await threeMembers();
    alice.connection.receive(
      dataFrame({
        roomId: room.roomId,
        from: alice.user.userId,
        to: alice.user.userId,
        docId: 'f',
      }),
    );

    expect(router.stats.dropped).toBe(1);
  });

  it('drops hellos and server control frames sent after joining', async () => {
    const { alice, bob, router, room } = await threeMembers();
    alice.connection.receive(
      helloFrame({
        roomId: room.roomId,
        userId: alice.user.userId,
        token: alice.user.token,
        credential: { kind: 'host', hostToken: room.hostToken },
      }),
    );
    alice.connection.receive(
      encodeControlEnvelope({
        type: 'participant-left',
        roomId: room.roomId,
        from: alice.user.userId,
        seq: 1,
        body: { userId: bob.user.userId },
      }),
    );

    expect(bob.peer.received).toEqual([]);
    expect(router.stats.dropped).toBe(2);
  });

  it('drops undecodable frames without closing the connection', async () => {
    const { alice, router } = await threeMembers();
    alice.connection.receive(new Uint8Array([9, 9, 9]));

    expect(alice.peer.closed).toBeNull();
    expect(router.stats.dropped).toBe(1);
  });

  it('never writes frame contents or tokens to the log', async () => {
    const { alice, logLines, room } = await threeMembers();
    alice.connection.receive(
      dataFrame({ roomId: room.roomId, from: alice.user.userId, docId: 'f' }),
    );
    alice.connection.disconnect();
    const log = logLines.join('\n');

    expect(logLines.length).toBeGreaterThan(0);
    expect(log).not.toContain(SECRET_MARKER);
    expect(log).not.toContain(room.hostToken);
    expect(log).not.toContain(room.invite.inviteToken);
    expect(log).not.toContain(alice.user.token);
  });
});

describe('RoomRouter leaving', () => {
  it('tells remaining members who left', async () => {
    const { host, approve } = await hostedRoom();
    const bob = approve('Bob');
    host.peer.clear();
    bob.connection.disconnect();

    expect(bodyOf(host.peer.envelopes(), 'participant-left')).toEqual({ userId: bob.user.userId });
  });

  it('forgets an empty room and lets the host return', async () => {
    const { host, room, connect, router } = await hostedRoom();
    host.connection.disconnect();

    expect(router.participantsOf(room.roomId)).toEqual([]);
    expect(
      connect(room.roomId, host.user, { kind: 'host', hostToken: room.hostToken }).connection
        .joined,
    ).toBe(true);
  });

  it('ignores frames after disconnecting', async () => {
    const { host, approve, room } = await hostedRoom();
    const bob = approve('Bob');
    host.peer.clear();
    bob.connection.disconnect();
    bob.connection.receive(dataFrame({ roomId: room.roomId, from: bob.user.userId, docId: 'f' }));

    expect(host.peer.types()).toEqual(['participant-left']);
  });

  it('does nothing when a connection closes before saying hello', async () => {
    const { router } = await routerFixture();
    const connection = router.connect(new FakePeer());
    connection.disconnect();

    expect(connection.joined).toBe(false);
  });
});

describe('RoomRouter host grace period', () => {
  it('keeps guests connected while the host is away and resumes when the host returns', async () => {
    const { room, host, approve, connect, router, fireTimers } = await hostedRoom();
    const guest = approve('Ada');
    guest.peer.clear();
    host.connection.disconnect();

    expect(guest.peer.closed).toBeNull();
    expect(guest.peer.types()).toEqual(['participant-left']);
    const back = connect(room.roomId, host.user, { kind: 'host', hostToken: room.hostToken });
    expect(back.connection.joined).toBe(true);
    expect(guest.peer.types()).toEqual(['participant-left', 'participant-joined']);
    fireTimers();
    expect(guest.peer.closed).toBeNull();
    expect(router.participantsOf(room.roomId).sort()).toEqual(
      [host.user.userId, guest.user.userId].sort(),
    );
  });

  it('closes every guest and deletes the room when the host stays away past the grace period', async () => {
    const { room, host, approve, directory, fireTimers, logLines } = await hostedRoom();
    const editor = approve('Ada');
    const viewer = approve('Grace', 'viewer');
    host.connection.disconnect();
    fireTimers();

    expect(editor.peer.closed?.code).toBe(CLOSE_CODES.hostOffline);
    expect(viewer.peer.closed?.code).toBe(CLOSE_CODES.hostOffline);
    expect(directory.has(room.roomId)).toBe(false);
    expect(logLines.some((line) => line.includes('host_grace_expired'))).toBe(true);
  });

  it('keeps counting the grace period when guests leave and come back', async () => {
    const { room, host, approve, invite, directory, fireTimers } = await hostedRoom();
    const guest = approve('Ada');
    host.connection.disconnect();
    guest.connection.disconnect();
    fireTimers();
    expect(directory.has(room.roomId)).toBe(true);

    const returning = invite(room, guest.user);
    expect(returning.connection.joined).toBe(true);
    fireTimers();
    expect(returning.peer.closed?.code).toBe(CLOSE_CODES.hostOffline);
    expect(directory.has(room.roomId)).toBe(false);
  });
});

describe('RoomRouter AI policy', () => {
  it('drops AI requests and answers when the relay forbids AI', async () => {
    const fixture = await routerFixture({ blockedTypes: new Set(AI_MESSAGE_TYPES) });
    const { room, client: host } = fixture.host();
    const guest = fixture.invite(room, fixture.user('Ama'));
    host.connection.receive(
      controlFrame(room.roomId, host.user.userId, 'join-decision', {
        userId: guest.user.userId,
        accept: true,
        role: 'editor',
      }),
    );
    host.peer.clear();
    const from = guest.user.userId;
    for (const type of [...AI_MESSAGE_TYPES, 'awareness'] as const) {
      guest.connection.receive(dataFrame({ roomId: room.roomId, from, docId: 'd', type }));
    }
    expect(host.peer.types()).toEqual(['awareness']);
    expect(fixture.router.stats.dropped).toBe(AI_MESSAGE_TYPES.length);
  });
});

describe('RoomRouter private classroom traffic', () => {
  it('delivers hands and exercise copies only to the person they are addressed to', async () => {
    const { room, host, approve, router } = await hostedRoom();
    const ama = approve('Ama', 'viewer');
    const kofi = approve('Kofi', 'viewer');
    host.peer.clear();
    kofi.peer.clear();
    const from = ama.user.userId;
    for (const type of ['hand', 'copy-sync', 'copy-update'] as const) {
      ama.connection.receive(dataFrame({ roomId: room.roomId, from, docId: 'd', type }));
      ama.connection.receive(
        dataFrame({ roomId: room.roomId, from, docId: 'd', type, to: host.user.userId }),
      );
    }
    expect(host.peer.types()).toEqual(['hand', 'copy-sync', 'copy-update']);
    expect(kofi.peer.types()).toEqual([]);
    expect(router.stats.dropped).toBe(3);
  });
});
