import {
  decodeControlBody,
  decodeEnvelope,
  encodeControlEnvelope,
  encodeEnvelope,
  SERVER_ID,
  type Envelope,
} from '@coedit/protocol';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/logger.js';
import { CLOSE_CODES, RoomRouter, type Connection, type Peer } from '../src/relay/roomRouter.js';
import { dataFrame, helloFrame, SECRET_MARKER } from './support/frames.js';

class FakePeer implements Peer {
  readonly received: Uint8Array[] = [];
  closed: { code: number; reason: string } | null = null;

  send(bytes: Uint8Array): void {
    this.received.push(bytes);
  }

  close(code: number, reason: string): void {
    this.closed = { code, reason };
  }

  envelopes(): Envelope[] {
    return this.received.map((bytes) => {
      const result = decodeEnvelope(bytes);
      if (!result.ok) {
        throw new Error(result.reason);
      }
      return result.envelope;
    });
  }

  clear(): void {
    this.received.length = 0;
  }
}

function setup(maxParticipants = 25) {
  const logLines: string[] = [];
  const router = new RoomRouter(
    { maxParticipants },
    createLogger((line) => logLines.push(line)),
  );
  const join = (roomId: string, userId: string): { peer: FakePeer; connection: Connection } => {
    const peer = new FakePeer();
    const connection = router.connect(peer);
    connection.receive(helloFrame(roomId, userId));
    return { peer, connection };
  };
  return { router, join, logLines };
}

describe('RoomRouter joining', () => {
  it('welcomes a participant with the current member list', () => {
    const { join } = setup();
    join('room', 'alice');
    const { peer } = join('room', 'bob');

    const [welcome] = peer.envelopes();
    expect(welcome?.type).toBe('welcome');
    expect(welcome?.from).toBe(SERVER_ID);
    expect(welcome?.to).toBe('bob');
    expect(decodeControlBody('welcome', welcome?.body ?? new Uint8Array())).toEqual({
      participants: ['alice', 'bob'],
    });
  });

  it('tells existing members who joined', () => {
    const { join } = setup();
    const alice = join('room', 'alice');
    alice.peer.clear();
    join('room', 'bob');

    const [notice] = alice.peer.envelopes();
    expect(notice?.type).toBe('participant-joined');
    expect(decodeControlBody('participant-joined', notice?.body ?? new Uint8Array())).toEqual({
      userId: 'bob',
    });
  });

  it('keeps rooms separate', () => {
    const { join, router } = setup();
    join('room-a', 'alice');
    join('room-b', 'bob');

    expect(router.participantsOf('room-a')).toEqual(['alice']);
    expect(router.participantsOf('room-b')).toEqual(['bob']);
  });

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
        body: { protocolVersion: 1, clientVersion: 'x' },
      }),
    ],
  ])('closes the connection on %s', (_label, frame) => {
    const { router } = setup();
    const peer = new FakePeer();
    const connection = router.connect(peer);
    connection.receive(frame);

    expect(peer.closed?.code).toBe(CLOSE_CODES.invalidHello);
    expect(connection.joined).toBe(false);
  });

  it('closes the connection on a hello with an invalid body', () => {
    const { router } = setup();
    const peer = new FakePeer();
    const frame = helloFrame('room', 'alice');
    const decoded = decodeEnvelope(frame);
    if (!decoded.ok) {
      throw new Error('fixture');
    }
    router
      .connect(peer)
      .receive(encodeEnvelope({ ...decoded.envelope, body: new Uint8Array([123]) }));

    expect(peer.closed?.code).toBe(CLOSE_CODES.invalidHello);
  });

  it('refuses a client speaking another protocol version', () => {
    const { router } = setup();
    const peer = new FakePeer();
    router.connect(peer).receive(helloFrame('room', 'alice', 99));

    expect(peer.closed?.code).toBe(CLOSE_CODES.unsupportedProtocol);
  });

  it('refuses a second connection for the same user', () => {
    const { join } = setup();
    join('room', 'alice');
    const second = join('room', 'alice');

    expect(second.peer.closed?.code).toBe(CLOSE_CODES.duplicateUser);
  });

  it('refuses joins beyond the participant limit', () => {
    const { join } = setup(2);
    join('room', 'a');
    join('room', 'b');

    expect(join('room', 'c').peer.closed?.code).toBe(CLOSE_CODES.roomFull);
  });
});

describe('RoomRouter routing', () => {
  function threeMembers() {
    const context = setup();
    const alice = context.join('room', 'alice');
    const bob = context.join('room', 'bob');
    const carol = context.join('room', 'carol');
    for (const member of [alice, bob, carol]) {
      member.peer.clear();
    }
    return { ...context, alice, bob, carol };
  }

  it('broadcasts a frame unchanged to everyone except the sender', () => {
    const { alice, bob, carol, router } = threeMembers();
    const frame = dataFrame({ roomId: 'room', from: 'alice', docId: 'file' });
    alice.connection.receive(frame);

    expect(alice.peer.received).toEqual([]);
    expect(bob.peer.received).toEqual([frame]);
    expect(carol.peer.received).toEqual([frame]);
    expect(router.stats.forwarded).toBe(2);
  });

  it('delivers a directed frame only to its recipient', () => {
    const { alice, bob, carol } = threeMembers();
    alice.connection.receive(dataFrame({ roomId: 'room', from: 'alice', to: 'carol', docId: 'f' }));

    expect(bob.peer.received).toEqual([]);
    expect(carol.peer.received).toHaveLength(1);
  });

  it.each([
    ['a spoofed sender', { roomId: 'room', from: 'bob', docId: 'f' }],
    ['another room', { roomId: 'other', from: 'alice', docId: 'f' }],
    ['a missing doc id', { roomId: 'room', from: 'alice' }],
    ['a missing nonce', { roomId: 'room', from: 'alice', docId: 'f', nonceBytes: 0 }],
    ['an unknown recipient', { roomId: 'room', from: 'alice', docId: 'f', to: 'zed' }],
    ['the sender as recipient', { roomId: 'room', from: 'alice', docId: 'f', to: 'alice' }],
  ])('drops a frame with %s', (_label, fields) => {
    const { alice, bob, carol, router } = threeMembers();
    alice.connection.receive(dataFrame(fields));

    expect(bob.peer.received).toEqual([]);
    expect(carol.peer.received).toEqual([]);
    expect(router.stats.dropped).toBe(1);
  });

  it('drops control frames sent by clients after joining', () => {
    const { alice, bob, router } = threeMembers();
    alice.connection.receive(helloFrame('room', 'alice'));
    alice.connection.receive(
      encodeControlEnvelope({
        type: 'participant-left',
        roomId: 'room',
        from: 'alice',
        seq: 1,
        body: { userId: 'bob' },
      }),
    );

    expect(bob.peer.received).toEqual([]);
    expect(router.stats.dropped).toBe(2);
  });

  it('drops undecodable frames without closing the connection', () => {
    const { alice, router } = threeMembers();
    alice.connection.receive(new Uint8Array([9, 9, 9]));

    expect(alice.peer.closed).toBeNull();
    expect(router.stats.dropped).toBe(1);
  });

  it('never writes frame contents to the log', () => {
    const { alice, logLines } = threeMembers();
    alice.connection.receive(dataFrame({ roomId: 'room', from: 'alice', docId: 'file' }));
    alice.connection.disconnect();

    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.join('\n')).not.toContain(SECRET_MARKER);
  });
});

describe('RoomRouter leaving', () => {
  it('tells remaining members who left', () => {
    const { join } = setup();
    const alice = join('room', 'alice');
    const bob = join('room', 'bob');
    bob.peer.clear();
    alice.connection.disconnect();

    const [notice] = bob.peer.envelopes();
    expect(notice?.type).toBe('participant-left');
    expect(decodeControlBody('participant-left', notice?.body ?? new Uint8Array())).toEqual({
      userId: 'alice',
    });
  });

  it('forgets a room once it is empty and lets the same user rejoin', () => {
    const { join, router } = setup();
    const alice = join('room', 'alice');
    alice.connection.disconnect();

    expect(router.participantsOf('room')).toEqual([]);
    expect(join('room', 'alice').connection.joined).toBe(true);
  });

  it('ignores frames after disconnecting', () => {
    const { join } = setup();
    const alice = join('room', 'alice');
    const bob = join('room', 'bob');
    bob.peer.clear();
    alice.connection.disconnect();
    alice.connection.receive(dataFrame({ roomId: 'room', from: 'alice', docId: 'f' }));

    expect(bob.peer.envelopes().map((envelope) => envelope.type)).toEqual(['participant-left']);
  });

  it('does nothing when a connection closes before saying hello', () => {
    const { router } = setup();
    const connection = router.connect(new FakePeer());
    connection.disconnect();

    expect(connection.joined).toBe(false);
  });
});
