import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { KeepAliveStore, PersistedRoom, StoredUpdate } from './keepAliveStore.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (
  room_id TEXT PRIMARY KEY,
  host_user_id TEXT NOT NULL,
  state TEXT NOT NULL,
  last_active_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS doc_snapshots (
  room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
  doc_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ciphertext BLOB NOT NULL,
  PRIMARY KEY (room_id, doc_id)
);
CREATE TABLE IF NOT EXISTS doc_updates (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
  doc_id TEXT NOT NULL,
  ciphertext BLOB NOT NULL,
  sender TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS doc_updates_by_doc ON doc_updates (room_id, doc_id, seq);
`;

interface RoomRow {
  room_id: string;
  host_user_id: string;
  state: string;
  last_active_at: number | bigint;
}

interface UpdateRow {
  seq: number | bigint;
  ciphertext: Uint8Array;
  sender: string;
  ts: number | bigint;
}

function roomOf(row: RoomRow): PersistedRoom {
  return {
    roomId: row.room_id,
    hostUserId: row.host_user_id,
    state: row.state,
    lastActiveAt: Number(row.last_active_at),
  };
}

export function openSqliteStore(path: string): KeepAliveStore {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const statements = {
    saveRoom: db.prepare(
      `INSERT INTO rooms (room_id, host_user_id, state, last_active_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (room_id) DO UPDATE SET host_user_id = excluded.host_user_id,
       state = excluded.state, last_active_at = excluded.last_active_at`,
    ),
    loadRooms: db.prepare('SELECT * FROM rooms ORDER BY room_id'),
    touchRoom: db.prepare(
      'UPDATE rooms SET last_active_at = MAX(last_active_at, ?) WHERE room_id = ?',
    ),
    deleteRoom: db.prepare('DELETE FROM rooms WHERE room_id = ?'),
    roomExists: db.prepare('SELECT 1 AS present FROM rooms WHERE room_id = ?'),
    appendUpdate: db.prepare(
      'INSERT INTO doc_updates (room_id, doc_id, ciphertext, sender, ts) VALUES (?, ?, ?, ?, ?)',
    ),
    putSnapshot: db.prepare(
      `INSERT INTO doc_snapshots (room_id, doc_id, seq, ciphertext) VALUES (?, ?, ?, ?)
       ON CONFLICT (room_id, doc_id) DO UPDATE SET seq = excluded.seq, ciphertext = excluded.ciphertext
       WHERE excluded.seq >= doc_snapshots.seq`,
    ),
    pruneUpdates: db.prepare(
      'DELETE FROM doc_updates WHERE room_id = ? AND doc_id = ? AND seq <= ?',
    ),
    snapshot: db.prepare(
      'SELECT seq, ciphertext FROM doc_snapshots WHERE room_id = ? AND doc_id = ?',
    ),
    updates: db.prepare(
      'SELECT seq, ciphertext, sender, ts FROM doc_updates WHERE room_id = ? AND doc_id = ? AND seq > ? ORDER BY seq',
    ),
    docIds: db.prepare(
      `SELECT doc_id FROM doc_snapshots WHERE room_id = ?
       UNION SELECT doc_id FROM doc_updates WHERE room_id = ? ORDER BY doc_id`,
    ),
    roomBytes: db.prepare(
      `SELECT COALESCE((SELECT SUM(LENGTH(ciphertext)) FROM doc_snapshots WHERE room_id = ?), 0)
       + COALESCE((SELECT SUM(LENGTH(ciphertext)) FROM doc_updates WHERE room_id = ?), 0) AS bytes`,
    ),
    expired: db.prepare('SELECT room_id FROM rooms WHERE last_active_at < ? ORDER BY room_id'),
  };
  const transaction = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  return {
    kind: 'sqlite',
    saveRoom: (room) => {
      statements.saveRoom.run(room.roomId, room.hostUserId, room.state, room.lastActiveAt);
      return Promise.resolve();
    },
    loadRooms: () =>
      Promise.resolve((statements.loadRooms.all() as unknown as RoomRow[]).map(roomOf)),
    touchRoom: (roomId, ts) => {
      statements.touchRoom.run(ts, roomId);
      return Promise.resolve();
    },
    deleteRoom: (roomId) => {
      statements.deleteRoom.run(roomId);
      return Promise.resolve();
    },
    appendUpdate: (roomId, docId, update) => {
      if (statements.roomExists.get(roomId) === undefined) {
        return Promise.reject(new Error('Unknown keep-alive room.'));
      }
      const result = statements.appendUpdate.run(
        roomId,
        docId,
        update.ciphertext,
        update.sender,
        update.ts,
      );
      return Promise.resolve(Number(result.lastInsertRowid));
    },
    putSnapshot: (roomId, docId, ciphertext, coversSeq) => {
      if (statements.roomExists.get(roomId) === undefined) {
        return Promise.reject(new Error('Unknown keep-alive room.'));
      }
      transaction(() => {
        statements.putSnapshot.run(roomId, docId, coversSeq, ciphertext);
        statements.pruneUpdates.run(roomId, docId, coversSeq);
      });
      return Promise.resolve();
    },
    readDoc: (roomId, docId) => {
      const snapshot = statements.snapshot.get(roomId, docId) as
        { seq: number | bigint; ciphertext: Uint8Array } | undefined;
      const snapshotSeq = snapshot === undefined ? 0 : Number(snapshot.seq);
      const rows = statements.updates.all(roomId, docId, snapshotSeq) as unknown as UpdateRow[];
      const updates: StoredUpdate[] = rows.map((row) => ({
        seq: Number(row.seq),
        ciphertext: new Uint8Array(row.ciphertext),
        sender: row.sender,
        ts: Number(row.ts),
      }));
      return Promise.resolve({
        snapshot: snapshot === undefined ? null : new Uint8Array(snapshot.ciphertext),
        snapshotSeq,
        updates,
      });
    },
    docIds: (roomId) =>
      Promise.resolve(
        (statements.docIds.all(roomId, roomId) as unknown as { doc_id: string }[]).map(
          (row) => row.doc_id,
        ),
      ),
    roomBytes: (roomId) => {
      const row = statements.roomBytes.get(roomId, roomId) as { bytes: number | bigint };
      return Promise.resolve(Number(row.bytes));
    },
    expireRooms: (inactiveBefore) => {
      const ids = transaction(() => {
        const rows = statements.expired.all(inactiveBefore) as unknown as { room_id: string }[];
        for (const row of rows) {
          statements.deleteRoom.run(row.room_id);
        }
        return rows.map((row) => row.room_id);
      });
      return Promise.resolve(ids);
    },
    close: () => {
      db.close();
      return Promise.resolve();
    },
  };
}
