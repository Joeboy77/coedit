import pg from 'pg';
import type { KeepAliveStore, PersistedRoom } from './keepAliveStore.js';

const schema = (t: TableNames): string => `
CREATE TABLE IF NOT EXISTS ${t.rooms} (
  room_id TEXT PRIMARY KEY,
  host_user_id TEXT NOT NULL,
  state TEXT NOT NULL,
  last_active_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${t.snapshots} (
  room_id TEXT NOT NULL REFERENCES ${t.rooms}(room_id) ON DELETE CASCADE,
  doc_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  ciphertext BYTEA NOT NULL,
  PRIMARY KEY (room_id, doc_id)
);
CREATE TABLE IF NOT EXISTS ${t.updates} (
  seq BIGSERIAL PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES ${t.rooms}(room_id) ON DELETE CASCADE,
  doc_id TEXT NOT NULL,
  ciphertext BYTEA NOT NULL,
  sender TEXT NOT NULL,
  ts BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS ${t.index} ON ${t.updates} (room_id, doc_id, seq);
`;

export interface TableNames {
  readonly rooms: string;
  readonly snapshots: string;
  readonly updates: string;
  readonly index: string;
}

const PREFIX = /^[a-z_][a-z0-9_]{0,40}$/;

export function tableNames(prefix: string): TableNames {
  if (!PREFIX.test(prefix)) {
    throw new Error('Invalid table prefix.');
  }
  return {
    rooms: `${prefix}rooms`,
    snapshots: `${prefix}doc_snapshots`,
    updates: `${prefix}doc_updates`,
    index: `${prefix}doc_updates_by_doc`,
  };
}

export const DEFAULT_TABLE_PREFIX = 'coedit_';

interface RoomRow {
  room_id: string;
  host_user_id: string;
  state: string;
  last_active_at: string;
}

function roomOf(row: RoomRow): PersistedRoom {
  return {
    roomId: row.room_id,
    hostUserId: row.host_user_id,
    state: row.state,
    lastActiveAt: Number(row.last_active_at),
  };
}

function bytes(value: Buffer): Uint8Array {
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
}

export async function openPostgresStore(
  connectionString: string,
  prefix = DEFAULT_TABLE_PREFIX,
): Promise<KeepAliveStore> {
  const t = tableNames(prefix);
  const pool = new pg.Pool({ connectionString, max: 5, idleTimeoutMillis: 30_000 });
  pool.on('error', () => undefined);
  await pool.query(schema(t));

  const requireRoom = async (client: pg.PoolClient | pg.Pool, roomId: string): Promise<void> => {
    const found = await client.query(`SELECT 1 FROM ${t.rooms} WHERE room_id = $1`, [roomId]);
    if (found.rowCount === 0) {
      throw new Error('Unknown keep-alive room.');
    }
  };

  const inTransaction = async <T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  };

  return {
    kind: 'postgres',
    saveRoom: async (room) => {
      await pool.query(
        `INSERT INTO ${t.rooms} (room_id, host_user_id, state, last_active_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (room_id) DO UPDATE SET host_user_id = EXCLUDED.host_user_id,
         state = EXCLUDED.state, last_active_at = EXCLUDED.last_active_at`,
        [room.roomId, room.hostUserId, room.state, room.lastActiveAt],
      );
    },
    loadRooms: async () => {
      const result = await pool.query<RoomRow>(`SELECT * FROM ${t.rooms} ORDER BY room_id`);
      return result.rows.map(roomOf);
    },
    touchRoom: async (roomId, ts) => {
      await pool.query(
        `UPDATE ${t.rooms} SET last_active_at = GREATEST(last_active_at, $1) WHERE room_id = $2`,
        [ts, roomId],
      );
    },
    deleteRoom: async (roomId) => {
      await pool.query(`DELETE FROM ${t.rooms} WHERE room_id = $1`, [roomId]);
    },
    appendUpdate: async (roomId, docId, update) => {
      await requireRoom(pool, roomId);
      const result = await pool.query<{ seq: string }>(
        `INSERT INTO ${t.updates} (room_id, doc_id, ciphertext, sender, ts)
         VALUES ($1, $2, $3, $4, $5) RETURNING seq`,
        [roomId, docId, Buffer.from(update.ciphertext), update.sender, update.ts],
      );
      return Number(result.rows[0]?.seq ?? 0);
    },
    putSnapshot: async (roomId, docId, ciphertext, coversSeq) => {
      await inTransaction(async (client) => {
        await requireRoom(client, roomId);
        await client.query(
          `INSERT INTO ${t.snapshots} (room_id, doc_id, seq, ciphertext) VALUES ($1, $2, $3, $4)
           ON CONFLICT (room_id, doc_id) DO UPDATE SET seq = EXCLUDED.seq, ciphertext = EXCLUDED.ciphertext
           WHERE EXCLUDED.seq >= ${t.snapshots}.seq`,
          [roomId, docId, coversSeq, Buffer.from(ciphertext)],
        );
        await client.query(
          `DELETE FROM ${t.updates} WHERE room_id = $1 AND doc_id = $2 AND seq <= $3`,
          [roomId, docId, coversSeq],
        );
      });
    },
    readDoc: async (roomId, docId) => {
      const snapshot = await pool.query<{ seq: string; ciphertext: Buffer }>(
        `SELECT seq, ciphertext FROM ${t.snapshots} WHERE room_id = $1 AND doc_id = $2`,
        [roomId, docId],
      );
      const stored = snapshot.rows[0];
      const snapshotSeq = stored === undefined ? 0 : Number(stored.seq);
      const updates = await pool.query<{
        seq: string;
        ciphertext: Buffer;
        sender: string;
        ts: string;
      }>(
        `SELECT seq, ciphertext, sender, ts FROM ${t.updates}
         WHERE room_id = $1 AND doc_id = $2 AND seq > $3 ORDER BY seq`,
        [roomId, docId, snapshotSeq],
      );
      return {
        snapshot: stored === undefined ? null : bytes(stored.ciphertext),
        snapshotSeq,
        updates: updates.rows.map((row) => ({
          seq: Number(row.seq),
          ciphertext: bytes(row.ciphertext),
          sender: row.sender,
          ts: Number(row.ts),
        })),
      };
    },
    docIds: async (roomId) => {
      const result = await pool.query<{ doc_id: string }>(
        `SELECT doc_id FROM ${t.snapshots} WHERE room_id = $1
         UNION SELECT doc_id FROM ${t.updates} WHERE room_id = $1 ORDER BY doc_id`,
        [roomId],
      );
      return result.rows.map((row) => row.doc_id);
    },
    roomBytes: async (roomId) => {
      const result = await pool.query<{ bytes: string }>(
        `SELECT COALESCE((SELECT SUM(OCTET_LENGTH(ciphertext)) FROM ${t.snapshots} WHERE room_id = $1), 0)
         + COALESCE((SELECT SUM(OCTET_LENGTH(ciphertext)) FROM ${t.updates} WHERE room_id = $1), 0) AS bytes`,
        [roomId],
      );
      return Number(result.rows[0]?.bytes ?? 0);
    },
    expireRooms: async (inactiveBefore) => {
      const result = await pool.query<{ room_id: string }>(
        `DELETE FROM ${t.rooms} WHERE last_active_at < $1 RETURNING room_id`,
        [inactiveBefore],
      );
      return result.rows.map((row) => row.room_id).sort();
    },
    close: async () => {
      await pool.end();
    },
  };
}

export async function dropPostgresTables(connectionString: string, prefix: string): Promise<void> {
  const t = tableNames(prefix);
  const pool = new pg.Pool({ connectionString, max: 1 });
  try {
    await pool.query(`DROP TABLE IF EXISTS ${t.updates}, ${t.snapshots}, ${t.rooms}`);
  } finally {
    await pool.end();
  }
}
