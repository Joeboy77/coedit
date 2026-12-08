import { appendFile, mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeHistory } from '@coedit/core';
import { idSchema } from '@coedit/protocol';

export const HISTORY_SUFFIX = '.jsonl';
const HEADER_BYTES = 4_096;

export interface StoredHistory {
  readonly roomId: string;
  readonly label: string;
  readonly startedAt: number;
  readonly bytes: number;
}

export interface HistoryStore {
  append(roomId: string, lines: readonly string[]): Promise<void>;
  read(roomId: string): Promise<string | null>;
  size(roomId: string): Promise<number>;
  remove(roomId: string): Promise<void>;
  list(): Promise<StoredHistory[]>;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export function fileHistoryStore(directory: string): HistoryStore {
  const pathOf = (roomId: string): string => {
    if (!idSchema.safeParse(roomId).success) {
      throw new Error('Invalid room id.');
    }
    return join(directory, `${roomId}${HISTORY_SUFFIX}`);
  };
  const header = async (roomId: string): Promise<StoredHistory | null> => {
    const handle = await open(pathOf(roomId), 'r');
    try {
      const buffer = Buffer.alloc(HEADER_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0);
      const firstLine = buffer.subarray(0, bytesRead).toString('utf8').split('\n')[0] ?? '';
      const room = decodeHistory(firstLine)[0];
      const { size } = await handle.stat();
      return room?.kind === 'room'
        ? { roomId, label: room.label, startedAt: room.ts, bytes: size }
        : null;
    } finally {
      await handle.close();
    }
  };
  return {
    append: async (roomId, lines) => {
      if (lines.length === 0) {
        return;
      }
      await mkdir(directory, { recursive: true });
      await appendFile(pathOf(roomId), `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    },
    read: async (roomId) => {
      try {
        return await readFile(pathOf(roomId), 'utf8');
      } catch (error) {
        if (isMissing(error)) {
          return null;
        }
        throw error;
      }
    },
    size: async (roomId) => {
      try {
        return (await stat(pathOf(roomId))).size;
      } catch (error) {
        if (isMissing(error)) {
          return 0;
        }
        throw error;
      }
    },
    remove: async (roomId) => {
      await rm(pathOf(roomId), { force: true });
    },
    list: async () => {
      let names: string[];
      try {
        names = await readdir(directory);
      } catch (error) {
        if (isMissing(error)) {
          return [];
        }
        throw error;
      }
      const stored = await Promise.all(
        names
          .filter((name) => name.endsWith(HISTORY_SUFFIX))
          .map((name) => name.slice(0, -HISTORY_SUFFIX.length))
          .filter((roomId) => idSchema.safeParse(roomId).success)
          .map((roomId) => header(roomId).catch(() => null)),
      );
      return stored
        .filter((entry): entry is StoredHistory => entry !== null)
        .sort((left, right) => right.startedAt - left.startedAt);
    },
  };
}
