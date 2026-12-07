export interface StoredUpdate {
  readonly seq: number;
  readonly ciphertext: Uint8Array;
  readonly sender: string;
  readonly ts: number;
}

export interface StoredDoc {
  readonly snapshot: Uint8Array | null;
  readonly snapshotSeq: number;
  readonly updates: readonly StoredUpdate[];
}

export interface NewUpdate {
  readonly ciphertext: Uint8Array;
  readonly sender: string;
  readonly ts: number;
}

export interface PersistedRoom {
  readonly roomId: string;
  readonly hostUserId: string;
  readonly state: string;
  readonly lastActiveAt: number;
}

export interface KeepAliveStore {
  readonly kind: 'sqlite' | 'postgres';
  readonly saveRoom: (room: PersistedRoom) => Promise<void>;
  readonly loadRooms: () => Promise<PersistedRoom[]>;
  readonly touchRoom: (roomId: string, ts: number) => Promise<void>;
  readonly deleteRoom: (roomId: string) => Promise<void>;
  readonly appendUpdate: (roomId: string, docId: string, update: NewUpdate) => Promise<number>;
  readonly putSnapshot: (
    roomId: string,
    docId: string,
    ciphertext: Uint8Array,
    coversSeq: number,
  ) => Promise<void>;
  readonly readDoc: (roomId: string, docId: string) => Promise<StoredDoc>;
  readonly docIds: (roomId: string) => Promise<string[]>;
  readonly roomBytes: (roomId: string) => Promise<number>;
  readonly expireRooms: (inactiveBefore: number) => Promise<string[]>;
  readonly close: () => Promise<void>;
}

export const EMPTY_DOC: StoredDoc = { snapshot: null, snapshotSeq: 0, updates: [] };
