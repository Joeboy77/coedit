import { describe, expect, it } from 'vitest';
import { MAX_INVITES_PER_ROOM, RoomDirectory } from '../src/rooms/roomDirectory.js';

function directory(maxRooms = 10) {
  let now = 0;
  const rooms = new RoomDirectory({ maxRooms, idleRoomMs: 1_000, now: () => now });
  return {
    rooms,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function create(rooms: RoomDirectory, host = 'host') {
  const room = rooms.create(host);
  if (room === null) {
    throw new Error('full');
  }
  return room;
}

describe('RoomDirectory', () => {
  it('expires invites with a lifetime and keeps those without one', () => {
    const { rooms, advance } = directory();
    const room = create(rooms);
    const forever = rooms.createInvite(room.roomId, null);
    const brief = rooms.createInvite(room.roomId, 100);
    advance(100);

    expect(rooms.isValidInvite(room.roomId, forever?.inviteToken ?? '')).toBe(true);
    expect(rooms.isValidInvite(room.roomId, brief?.inviteToken ?? '')).toBe(false);
  });

  it('caps invites per room', () => {
    const { rooms } = directory();
    const room = create(rooms);
    for (let index = 1; index < MAX_INVITES_PER_ROOM; index += 1) {
      rooms.createInvite(room.roomId, null);
    }

    expect(rooms.createInvite(room.roomId, null)).toBeNull();
  });

  it('tracks member roles and bans', () => {
    const { rooms } = directory();
    const room = create(rooms);
    rooms.admit(room.roomId, 'ada', 'viewer');

    expect(rooms.roleOf(room.roomId, 'host')).toBe('host');
    expect(rooms.roleOf(room.roomId, 'ada')).toBe('viewer');
    expect(rooms.setRole(room.roomId, 'ada', 'editor')).toBe(true);
    expect(rooms.setRole(room.roomId, 'nobody', 'editor')).toBe(false);
    rooms.ban(room.roomId, 'ada');
    rooms.admit(room.roomId, 'ada', 'editor');
    rooms.ban(room.roomId, 'host');

    expect(rooms.isBanned(room.roomId, 'ada')).toBe(true);
    expect(rooms.roleOf(room.roomId, 'ada')).toBeNull();
    expect(rooms.roleOf(room.roomId, 'host')).toBe('host');
  });

  it('never makes the host a guest member', () => {
    const { rooms } = directory();
    const room = create(rooms);
    rooms.admit(room.roomId, 'host', 'viewer');

    expect(rooms.roleOf(room.roomId, 'host')).toBe('host');
  });

  it('sweeps rooms that stay idle, but not connected ones', () => {
    const { rooms, advance } = directory();
    const idle = create(rooms, 'a');
    const busy = create(rooms, 'b');
    rooms.connected(busy.roomId);
    advance(1_000);

    expect(rooms.sweep()).toEqual([idle.roomId]);
    rooms.disconnected(busy.roomId);
    advance(999);
    expect(rooms.sweep()).toEqual([]);
    advance(1);
    expect(rooms.sweep()).toEqual([busy.roomId]);
  });

  it('refuses rooms beyond the limit until idle rooms expire', () => {
    const { rooms, advance } = directory(1);
    create(rooms);

    expect(rooms.create('other')).toBeNull();
    advance(1_000);
    expect(rooms.create('other')).not.toBeNull();
  });

  it('answers questions about unknown rooms safely', () => {
    const { rooms } = directory();

    expect(rooms.checkHost('x', 'host')).toBe('not_found');
    expect(rooms.hostOf('x')).toBeNull();
    expect(rooms.createInvite('x', null)).toBeNull();
    expect(rooms.revokeInvite('x', 'i')).toBe(false);
    expect(rooms.isHostToken('x', 'host', 't')).toBe(false);
    expect(rooms.isValidInvite('x', 't')).toBe(false);
    expect(rooms.roleOf('x', 'host')).toBeNull();
    expect(rooms.isBanned('x', 'host')).toBe(false);
    expect(rooms.setRole('x', 'a', 'viewer')).toBe(false);
    rooms.admit('x', 'a', 'editor');
    rooms.ban('x', 'a');
    rooms.connected('x');
    rooms.disconnected('x');
  });
});

describe('RoomDirectory host absence', () => {
  it('measures how long the host has been away', () => {
    let now = 1_000;
    const directory = new RoomDirectory({ maxRooms: 5, idleRoomMs: 60_000, now: () => now });
    const room = directory.create('host');
    expect(room).not.toBeNull();
    const roomId = room?.roomId ?? '';
    expect(directory.hostAwayFor(roomId)).toBeNull();
    directory.hostDisconnected(roomId);
    now += 2_500;
    expect(directory.hostAwayFor(roomId)).toBe(2_500);
    directory.hostConnected(roomId);
    expect(directory.hostAwayFor(roomId)).toBeNull();
    expect(directory.hostAwayFor('missing')).toBeNull();
  });
});
