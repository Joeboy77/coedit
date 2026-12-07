import {
  CLOSE_CODES,
  decodeControlBody,
  decodeEnvelope,
  encodeControlEnvelope,
  generateRoomKey,
  initCrypto,
  sealEnvelope,
  SERVER_ID,
  type ControlBody,
  type Role,
  type ServerControlType,
} from '@coedit/protocol';
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import type { RelaySocketHandlers } from '../src/relaySocket.js';
import {
  ABNORMAL_CLOSURE,
  reconnectDelay,
  RoomClient,
  shouldReconnect,
  type ConnectionState,
  type RoomClientOptions,
} from '../src/roomClient.js';
import { ClockScheduler } from './support.js';

const ROOM = 'room';
const ME = 'alice';

let key: Uint8Array;

beforeAll(async () => {
  await initCrypto();
  key = generateRoomKey();
});

interface Connection {
  readonly handlers: RelaySocketHandlers;
  readonly sent: Uint8Array[];
  closed: boolean;
  pings: number;
}

class Sockets {
  readonly connections: Connection[] = [];
  supportsPing = true;

  readonly connect = (_url: string, handlers: RelaySocketHandlers) => {
    const connection: Connection = { handlers, sent: [], closed: false, pings: 0 };
    this.connections.push(connection);
    return {
      send: (bytes: Uint8Array) => {
        connection.sent.push(bytes);
      },
      close: () => {
        connection.closed = true;
      },
      ...(this.supportsPing
        ? {
            ping: () => {
              connection.pings += 1;
            },
          }
        : {}),
    };
  };

  get latest(): Connection {
    const connection = this.connections.at(-1);
    if (connection === undefined) {
      throw new Error('No connection yet.');
    }
    return connection;
  }
}

function control<T extends ServerControlType>(type: T, body: ControlBody<T>): Uint8Array {
  return encodeControlEnvelope({ type, roomId: ROOM, from: SERVER_ID, to: ME, seq: 0, body });
}

function welcome(role: Role, others: readonly (readonly [string, Role])[]): Uint8Array {
  return control('welcome', {
    role,
    participants: [[ME, role] as const, ...others].map(([userId, memberRole]) => ({
      userId,
      role: memberRole,
      profile: { name: userId, github: null },
    })),
  });
}

function helloToken(connection: Connection): string | null {
  const first = connection.sent[0];
  if (first === undefined) {
    return null;
  }
  const decoded = decodeEnvelope(first);
  if (!decoded.ok) {
    return null;
  }
  return decodeControlBody('hello', decoded.envelope.body)?.token ?? null;
}

async function joined(options: Partial<RoomClientOptions> = {}) {
  const sockets = new Sockets();
  const clock = new ClockScheduler();
  const client = new RoomClient({
    url: 'ws://relay',
    roomId: ROOM,
    userId: ME,
    key,
    clientVersion: 'test',
    token: 'token-1',
    credential: { kind: 'invite', inviteToken: 'invite' },
    connect: sockets.connect,
    scheduler: clock,
    now: clock.now,
    reconnect: { random: () => 0.5 },
    ...options,
  });
  const states: ConnectionState[] = [];
  const events: string[] = [];
  client.onConnectionChange.on((state) => states.push(state));
  client.onParticipantLeft.on((userId) => events.push(`left:${userId}`));
  client.onParticipantJoined.on((userId) => events.push(`joined:${userId}`));
  const connecting = client.connect();
  sockets.latest.handlers.onOpen();
  sockets.latest.handlers.onMessage(welcome('editor', [['bob', 'host']]));
  await connecting;
  return { sockets, clock, client, states, events };
}

describe('reconnectDelay', () => {
  it('doubles from half a second to thirty seconds', () => {
    const top = { random: () => 1 };
    expect([0, 1, 2, 3, 6, 7, 20].map((attempt) => reconnectDelay(attempt, top))).toEqual([
      500, 1_000, 2_000, 4_000, 30_000, 30_000, 30_000,
    ]);
  });

  it('keeps jitter between half and all of the ceiling', () => {
    fc.assert(
      fc.property(fc.nat(40), fc.double({ min: 0, max: 1, noNaN: true }), (attempt, value) => {
        const ceiling = Math.min(30_000, 500 * 2 ** Math.min(attempt, 30));
        const delay = reconnectDelay(attempt, { random: () => value });
        expect(delay).toBeGreaterThanOrEqual(Math.floor(ceiling / 2));
        expect(delay).toBeLessThanOrEqual(ceiling);
      }),
    );
  });
});

describe('shouldReconnect', () => {
  it('retries network failures and temporary refusals only', () => {
    expect(shouldReconnect(ABNORMAL_CLOSURE, false)).toBe(true);
    expect(shouldReconnect(1001, false)).toBe(true);
    expect(shouldReconnect(1011, false)).toBe(true);
    expect(shouldReconnect(CLOSE_CODES.helloTimeout, false)).toBe(true);
    expect(shouldReconnect(CLOSE_CODES.rateLimited, false)).toBe(true);
    expect(shouldReconnect(CLOSE_CODES.duplicateUser, true)).toBe(true);
    expect(shouldReconnect(CLOSE_CODES.duplicateUser, false)).toBe(false);
    for (const code of [
      CLOSE_CODES.removed,
      CLOSE_CODES.roomEnded,
      CLOSE_CODES.hostOffline,
      CLOSE_CODES.unauthorized,
      CLOSE_CODES.roomNotFound,
      1008,
      1009,
    ]) {
      expect(shouldReconnect(code, false)).toBe(false);
    }
  });
});

describe('RoomClient reconnection', () => {
  it('reconnects after a dropped connection, with a fresh token, and reports the participants again', async () => {
    let refreshes = 0;
    const { sockets, clock, client, states, events } = await joined({
      refreshToken: () => {
        refreshes += 1;
        return Promise.resolve(`token-${String(refreshes + 1)}`);
      },
    });
    const closes: number[] = [];
    client.onClose.on((info) => closes.push(info.code));

    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'network');
    expect(client.isReconnecting).toBe(true);
    expect(states).toEqual(['reconnecting']);
    expect(events).toEqual(['left:bob']);
    expect([...client.participants]).toEqual([]);
    expect(sockets.connections).toHaveLength(1);

    clock.advance(375);
    await Promise.resolve();
    expect(sockets.connections).toHaveLength(2);
    sockets.latest.handlers.onOpen();
    expect(helloToken(sockets.latest)).toBe('token-2');
    sockets.latest.handlers.onMessage(welcome('editor', [['bob', 'host']]));

    expect(client.isOpen).toBe(true);
    expect(states).toEqual(['reconnecting', 'open']);
    expect(events).toEqual(['left:bob', 'joined:bob']);
    expect(closes).toEqual([]);
  });

  it('backs off further after each failed attempt and resets after success', async () => {
    const { sockets, clock, client } = await joined();
    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'network');
    expect(clock.delays()).toEqual([375]);
    clock.advance(375);
    await Promise.resolve();
    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'still down');
    expect(clock.delays()).toEqual([750]);
    clock.advance(750);
    await Promise.resolve();
    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'still down');
    expect(clock.delays()).toEqual([1_500]);
    clock.advance(1_500);
    await Promise.resolve();
    sockets.latest.handlers.onOpen();
    sockets.latest.handlers.onMessage(welcome('editor', []));
    expect(client.isOpen).toBe(true);
    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'again');
    expect(clock.delays()).toEqual([375]);
  });

  it('treats a server that never answers the hello as down and tries again', async () => {
    const { sockets, clock, client } = await joined();
    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'network');
    clock.advance(375);
    await Promise.resolve();
    sockets.latest.handlers.onOpen();
    clock.advance(15_000);
    expect(sockets.connections[1]?.closed).toBe(true);
    expect(client.isReconnecting).toBe(true);
    clock.advance(750);
    await Promise.resolve();
    expect(sockets.connections).toHaveLength(3);
  });

  it('stops for good when the server says the room is over', async () => {
    const { sockets, clock, client } = await joined();
    const closes: number[] = [];
    client.onClose.on((info) => closes.push(info.code));
    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'network');
    clock.advance(375);
    await Promise.resolve();
    sockets.latest.handlers.onClose(CLOSE_CODES.hostOffline, 'hostOffline');
    expect(closes).toEqual([CLOSE_CODES.hostOffline]);
    clock.advance(60_000);
    expect(sockets.connections).toHaveLength(2);
  });

  it('retries while the server still holds the old connection', async () => {
    const { sockets, clock, client } = await joined();
    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'network');
    clock.advance(375);
    await Promise.resolve();
    sockets.latest.handlers.onClose(CLOSE_CODES.duplicateUser, 'duplicateUser');
    expect(client.isReconnecting).toBe(true);
  });

  it('never reconnects when reconnection is turned off', async () => {
    const { sockets, client } = await joined({ reconnect: false });
    const closes: number[] = [];
    client.onClose.on((info) => closes.push(info.code));
    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'network');
    expect(closes).toEqual([ABNORMAL_CLOSURE]);
  });

  it('stops trying when closed by the user', async () => {
    const { sockets, clock, client } = await joined();
    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'network');
    client.close();
    clock.advance(60_000);
    expect(sockets.connections).toHaveLength(1);
  });

  it('ignores events from a connection it already gave up on', async () => {
    const { sockets, clock, client, states } = await joined();
    const first = sockets.latest;
    first.handlers.onClose(ABNORMAL_CLOSURE, 'network');
    clock.advance(375);
    await Promise.resolve();
    first.handlers.onMessage(welcome('editor', []));
    first.handlers.onClose(ABNORMAL_CLOSURE, 'late');
    expect(client.isReconnecting).toBe(true);
    expect(states).toEqual(['reconnecting']);
  });

  it('reports a role that changed while it was away', async () => {
    const { sockets, clock, client } = await joined();
    const roles: string[] = [];
    client.onRoleChanged.on((change) => roles.push(`${change.userId}:${change.role}`));
    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'network');
    clock.advance(375);
    await Promise.resolve();
    sockets.latest.handlers.onOpen();
    sockets.latest.handlers.onMessage(welcome('viewer', [['bob', 'host']]));
    expect(roles).toEqual([`${ME}:viewer`]);
    expect(client.role).toBe('viewer');
  });

  it('accepts messages again from peers that restarted their sequence while it was away', async () => {
    const { sockets, clock, client } = await joined();
    const received: number[] = [];
    client.onMessage.on(() => received.push(1));
    const frame = (seq: number) =>
      sealEnvelope(key, {
        type: 'doc-update',
        roomId: ROOM,
        docId: 'file',
        from: 'bob',
        seq,
        payload: new Uint8Array([1]),
      });
    sockets.latest.handlers.onMessage(frame(50));
    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'network');
    clock.advance(375);
    await Promise.resolve();
    sockets.latest.handlers.onOpen();
    sockets.latest.handlers.onMessage(welcome('editor', [['bob', 'host']]));
    sockets.latest.handlers.onMessage(frame(1));
    expect(received).toHaveLength(2);
  });

  it('retries later when refreshing the token fails', async () => {
    let calls = 0;
    const { sockets, clock } = await joined({
      refreshToken: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error('offline')) : Promise.resolve('fresh');
      },
    });
    sockets.latest.handlers.onClose(ABNORMAL_CLOSURE, 'network');
    clock.advance(375);
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets.connections).toHaveLength(1);
    clock.advance(750);
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets.connections).toHaveLength(2);
  });
});

describe('RoomClient ping', () => {
  it('measures the round trip every interval', async () => {
    const { sockets, clock, client } = await joined({ pingIntervalMs: 1_000 });
    const rtts: number[] = [];
    client.onRtt.on((rtt) => rtts.push(rtt));
    clock.advance(1_000);
    expect(sockets.latest.pings).toBe(1);
    clock.advance(42);
    sockets.latest.handlers.onPong?.();
    expect(rtts).toEqual([42]);
    expect(client.rttMs).toBe(42);
    sockets.latest.handlers.onPong?.();
    expect(rtts).toEqual([42]);
  });

  it('treats a missing pong as a lost connection and reconnects', async () => {
    const { sockets, clock, client, states } = await joined({ pingIntervalMs: 1_000 });
    clock.advance(1_000);
    clock.advance(1_000);
    expect(sockets.connections[0]?.closed).toBe(true);
    expect(client.isReconnecting).toBe(true);
    expect(states).toEqual(['reconnecting']);
  });

  it('does not ping over sockets that cannot', async () => {
    const sockets = new Sockets();
    sockets.supportsPing = false;
    const clock = new ClockScheduler();
    const client = new RoomClient({
      url: 'ws://relay',
      roomId: ROOM,
      userId: ME,
      key,
      clientVersion: 'test',
      token: 't',
      credential: { kind: 'invite', inviteToken: 'i' },
      connect: sockets.connect,
      scheduler: clock,
      pingIntervalMs: 1_000,
    });
    const connecting = client.connect();
    sockets.latest.handlers.onOpen();
    sockets.latest.handlers.onMessage(welcome('editor', []));
    await connecting;
    clock.advance(10_000);
    expect(client.isOpen).toBe(true);
    expect(clock.delays()).toEqual([]);
  });
});
