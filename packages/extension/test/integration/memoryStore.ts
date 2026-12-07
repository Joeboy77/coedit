import type {
  KeepAliveStore,
  PersistedRoom,
  StoredDoc,
  StoredUpdate,
} from '@coedit/server/keepAliveStore';

interface MemoryDoc {
  snapshot: Uint8Array | null;
  snapshotSeq: number;
  updates: StoredUpdate[];
}

export interface MemoryKeepAliveStore extends KeepAliveStore {
  readonly rooms: Map<string, PersistedRoom>;
  readonly docs: Map<string, Map<string, MemoryDoc>>;
  allCiphertext(roomId: string): Uint8Array[];
}

export function memoryKeepAliveStore(): MemoryKeepAliveStore {
  const rooms = new Map<string, PersistedRoom>();
  const docs = new Map<string, Map<string, MemoryDoc>>();
  let seq = 0;
  const docOf = (roomId: string, docId: string): MemoryDoc => {
    if (!rooms.has(roomId)) {
      throw new Error('Unknown keep-alive room.');
    }
    const roomDocs = docs.get(roomId) ?? new Map<string, MemoryDoc>();
    docs.set(roomId, roomDocs);
    const doc = roomDocs.get(docId) ?? { snapshot: null, snapshotSeq: 0, updates: [] };
    roomDocs.set(docId, doc);
    return doc;
  };
  const remove = (roomId: string): void => {
    rooms.delete(roomId);
    docs.delete(roomId);
  };
  return {
    kind: 'sqlite',
    rooms,
    docs,
    allCiphertext: (roomId) =>
      [...(docs.get(roomId)?.values() ?? [])].flatMap((doc) => [
        ...(doc.snapshot === null ? [] : [doc.snapshot]),
        ...doc.updates.map((update) => update.ciphertext),
      ]),
    saveRoom: (room) => {
      const previous = rooms.get(room.roomId);
      rooms.set(room.roomId, {
        ...room,
        lastActiveAt: Math.max(room.lastActiveAt, previous?.lastActiveAt ?? 0),
      });
      return Promise.resolve();
    },
    loadRooms: () => Promise.resolve([...rooms.values()]),
    touchRoom: (roomId, ts) => {
      const room = rooms.get(roomId);
      if (room !== undefined) {
        rooms.set(roomId, { ...room, lastActiveAt: Math.max(room.lastActiveAt, ts) });
      }
      return Promise.resolve();
    },
    deleteRoom: (roomId) => {
      remove(roomId);
      return Promise.resolve();
    },
    appendUpdate: (roomId, docId, update) => {
      try {
        seq += 1;
        docOf(roomId, docId).updates.push({ seq, ...update });
        return Promise.resolve(seq);
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    putSnapshot: (roomId, docId, ciphertext, coversSeq) => {
      try {
        const doc = docOf(roomId, docId);
        if (coversSeq >= doc.snapshotSeq) {
          doc.snapshot = ciphertext;
          doc.snapshotSeq = coversSeq;
          doc.updates = doc.updates.filter((update) => update.seq > coversSeq);
        }
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    readDoc: (roomId, docId): Promise<StoredDoc> => {
      const doc = docs.get(roomId)?.get(docId);
      return Promise.resolve(
        doc === undefined
          ? { snapshot: null, snapshotSeq: 0, updates: [] }
          : {
              snapshot: doc.snapshot,
              snapshotSeq: doc.snapshotSeq,
              updates: doc.updates.filter((update) => update.seq > doc.snapshotSeq),
            },
      );
    },
    docIds: (roomId) => Promise.resolve([...(docs.get(roomId)?.keys() ?? [])].sort()),
    roomBytes: (roomId) =>
      Promise.resolve(
        [...(docs.get(roomId)?.values() ?? [])].reduce(
          (total, doc) =>
            total +
            (doc.snapshot?.byteLength ?? 0) +
            doc.updates.reduce((sum, update) => sum + update.ciphertext.byteLength, 0),
          0,
        ),
      ),
    expireRooms: (inactiveBefore) => {
      const expired = [...rooms.values()]
        .filter((room) => room.lastActiveAt < inactiveBefore)
        .map((room) => room.roomId)
        .sort();
      for (const roomId of expired) {
        remove(roomId);
      }
      return Promise.resolve(expired);
    },
    close: () => Promise.resolve(),
  };
}
