import { Emitter, type ConnectionState } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import { ConnectionStatus, type LinkState } from '../../src/session/connectionStatus.js';

function followed(): {
  status: ConnectionStatus;
  states: LinkState[];
  connection: Emitter<ConnectionState>;
  rtt: Emitter<number>;
  stop: () => void;
} {
  const status = new ConnectionStatus();
  const states: LinkState[] = [];
  status.onChange.on((state) => {
    states.push(state);
  });
  const connection = new Emitter<ConnectionState>();
  const rtt = new Emitter<number>();
  const stop = status.follow({ onConnectionChange: connection, onRtt: rtt });
  return { status, states, connection, rtt, stop };
}

describe('ConnectionStatus', () => {
  it('starts connected with no round trip time', () => {
    const status = new ConnectionStatus();
    expect(status.state).toBe('connected');
    expect(status.rttMs).toBeNull();
    expect(status.isHostAway).toBe(false);
  });

  it('follows the client between reconnecting and open', () => {
    const { status, states, connection } = followed();
    connection.emit('reconnecting');
    connection.emit('reconnecting');
    connection.emit('open');
    expect(states).toEqual(['reconnecting', 'connected']);
    expect(status.state).toBe('connected');
  });

  it('reports reconnecting ahead of host away', () => {
    const { status, states, connection } = followed();
    status.setHostAway(true);
    connection.emit('reconnecting');
    expect(status.state).toBe('reconnecting');
    connection.emit('open');
    status.setHostAway(false);
    expect(states).toEqual(['host_away', 'reconnecting', 'host_away', 'connected']);
  });

  it('emits when the round trip time changes', () => {
    const { status, states, rtt } = followed();
    rtt.emit(40);
    rtt.emit(40);
    rtt.emit(55);
    expect(status.rttMs).toBe(55);
    expect(states).toEqual(['connected', 'connected']);
  });

  it('stops following and clears listeners', () => {
    const { status, states, connection, stop } = followed();
    stop();
    connection.emit('reconnecting');
    expect(status.state).toBe('connected');
    status.dispose();
    status.setHostAway(true);
    expect(states).toEqual([]);
  });
});
