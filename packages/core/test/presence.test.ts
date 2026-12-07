import * as encoding from 'lib0/encoding';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { decodeAwarenessUpdate, MAX_AWARENESS_ENTRIES } from '../src/presence/awarenessUpdate.js';
import { Presence } from '../src/presence/presence.js';
import type { PresenceState } from '../src/presence/presenceState.js';
import { StepScheduler } from './support.js';

function stateFor(id: string, name = id): PresenceState {
  return {
    user: { id, name },
    fileId: null,
    selections: [],
    visible: null,
    following: null,
    typingAt: null,
  };
}

interface Sent {
  readonly payload: Uint8Array;
  readonly to?: string;
}

const live: Presence[] = [];

function presenceFor(userId: string, scheduler = new StepScheduler()) {
  const sent: Sent[] = [];
  const presence = new Presence(
    new Y.Doc(),
    userId,
    stateFor(userId),
    {
      send: (payload, to) => {
        sent.push(to === undefined ? { payload } : { payload, to });
      },
    },
    { scheduler, throttleMs: 80 },
  );
  live.push(presence);
  return { presence, sent, scheduler };
}

function forged(clientId: number, state: unknown, clock = 1): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, clientId);
  encoding.writeVarUint(encoder, clock);
  encoding.writeVarString(encoder, JSON.stringify(state));
  return encoding.toUint8Array(encoder);
}

afterEach(() => {
  for (const presence of live.splice(0)) {
    presence.dispose();
  }
});

describe('Presence', () => {
  it('announces its state as soon as it starts', () => {
    const { sent } = presenceFor('alice');

    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBeUndefined();
  });

  it('shows a peer once its state arrives, and answers with its own state', () => {
    const alice = presenceFor('alice');
    const bob = presenceFor('bob');
    const [announcement] = alice.sent;
    bob.presence.handleMessage('alice', announcement?.payload ?? new Uint8Array());

    expect(bob.presence.participants().map((participant) => participant.userId)).toEqual(['alice']);
    const reply = bob.sent.at(-1);
    expect(reply?.to).toBe('alice');
    alice.presence.handleMessage('bob', reply?.payload ?? new Uint8Array());
    expect(alice.presence.participants()[0]?.state.user.name).toBe('bob');
  });

  it('only answers the first time it hears from a client', () => {
    const alice = presenceFor('alice');
    const bob = presenceFor('bob');
    bob.presence.handleMessage('alice', alice.sent[0]?.payload ?? new Uint8Array());
    const before = bob.sent.length;
    alice.presence.update({ typingAt: 5 });
    alice.scheduler.runAll();
    bob.presence.handleMessage('alice', alice.sent.at(-1)?.payload ?? new Uint8Array());

    expect(bob.sent.length).toBe(before);
    expect(bob.presence.participants()[0]?.state.typingAt).toBe(5);
  });

  it('refuses a state that claims to be someone else', () => {
    const bob = presenceFor('bob');
    bob.presence.handleMessage('mallory', forged(123, stateFor('alice')));

    expect(bob.presence.participants()).toEqual([]);
    expect(bob.presence.rejected).toBe(1);
  });

  it('refuses updates to a client owned by another participant', () => {
    const bob = presenceFor('bob');
    bob.presence.handleMessage('alice', forged(123, stateFor('alice')));
    bob.presence.handleMessage('mallory', forged(123, stateFor('mallory'), 2));

    expect(bob.presence.participants().map((participant) => participant.state.user.name)).toEqual([
      'alice',
    ]);
    expect(bob.presence.rejected).toBe(1);
  });

  it('refuses updates that touch its own client', () => {
    const bob = presenceFor('bob');
    bob.presence.handleMessage('mallory', forged(bob.presence.clientId, stateFor('mallory'), 99));

    expect(bob.presence.localState?.user.id).toBe('bob');
    expect(bob.presence.rejected).toBe(1);
  });

  it.each([
    ['a state with an unexpected field', { ...stateFor('alice'), admin: true }],
    ['a state with too long a name', stateFor('alice', 'x'.repeat(65))],
    ['a null state for an unknown client', null],
  ])('refuses %s', (_label, state) => {
    const bob = presenceFor('bob');
    bob.presence.handleMessage('alice', forged(321, state));

    expect(bob.presence.rejected).toBe(1);
  });

  it('refuses undecodable updates', () => {
    const bob = presenceFor('bob');
    bob.presence.handleMessage('alice', new Uint8Array([5, 1]));

    expect(bob.presence.rejected).toBe(1);
  });

  it('sends at most one update per throttle window, plus the last change', () => {
    const alice = presenceFor('alice');
    alice.scheduler.runAll();
    alice.sent.length = 0;
    alice.presence.update({ typingAt: 1 });
    alice.presence.update({ typingAt: 2 });
    alice.presence.update({ typingAt: 3 });

    expect(alice.sent).toHaveLength(1);
    alice.scheduler.runAll();
    expect(alice.sent).toHaveLength(2);
    const bob = presenceFor('bob');
    for (const message of alice.sent) {
      bob.presence.handleMessage('alice', message.payload);
    }
    expect(bob.presence.participants()[0]?.state.typingAt).toBe(3);
  });

  it('forgets a participant who leaves and reports the change', () => {
    const alice = presenceFor('alice');
    const bob = presenceFor('bob');
    bob.presence.handleMessage('alice', alice.sent[0]?.payload ?? new Uint8Array());
    let changes = 0;
    bob.presence.onChange.on(() => {
      changes += 1;
    });
    bob.presence.handlePeerLeft('alice');

    expect(bob.presence.participants()).toEqual([]);
    expect(changes).toBe(1);
  });

  it('clears its state for everyone when disposed', () => {
    const alice = presenceFor('alice');
    const bob = presenceFor('bob');
    bob.presence.handleMessage('alice', alice.sent[0]?.payload ?? new Uint8Array());
    alice.presence.dispose();
    alice.presence.dispose();
    bob.presence.handleMessage('alice', alice.sent.at(-1)?.payload ?? new Uint8Array());

    expect(bob.presence.participants()).toEqual([]);
    alice.presence.update({ typingAt: 9 });
    expect(alice.presence.localState).toBeNull();
  });
});

describe('decodeAwarenessUpdate', () => {
  it('reads every entry of a valid update', () => {
    expect(decodeAwarenessUpdate(forged(7, { a: 1 }, 3))).toEqual([
      { clientId: 7, clock: 3, state: { a: 1 } },
    ]);
  });

  it('refuses more entries than allowed', () => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MAX_AWARENESS_ENTRIES + 1);

    expect(decodeAwarenessUpdate(encoding.toUint8Array(encoder))).toBeNull();
  });

  it('refuses trailing bytes and invalid JSON', () => {
    expect(decodeAwarenessUpdate(new Uint8Array([...forged(1, null), 0]))).toBeNull();
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarString(encoder, '{');
    expect(decodeAwarenessUpdate(encoding.toUint8Array(encoder))).toBeNull();
  });
});
