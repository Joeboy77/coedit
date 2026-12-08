import { idSchema } from '@coedit/protocol';
import { z } from 'zod';
import { fromBase64, toBase64 } from '../files/fileMessages.js';

export const MAX_HISTORY_LINE_LENGTH = 8 * 1024 * 1024;

const updateText = z
  .string()
  .max(MAX_HISTORY_LINE_LENGTH)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/);
const time = z.number().int().nonnegative();

const lineSchema = z.discriminatedUnion('k', [
  z.strictObject({
    k: z.literal('room'),
    ts: time,
    roomId: idSchema,
    label: z.string().max(256),
  }),
  z.strictObject({ k: z.literal('person'), userId: idSchema, name: z.string().min(1).max(64) }),
  z.strictObject({
    k: z.literal('file'),
    ts: time,
    fileId: idSchema,
    path: z.string().min(1).max(4_096),
  }),
  z.strictObject({ k: z.literal('base'), ts: time, docId: idSchema, update: updateText }),
  z.strictObject({
    k: z.literal('edit'),
    ts: time,
    docId: idSchema,
    userId: idSchema,
    update: updateText,
  }),
]);

export type HistoryRecord =
  | { readonly kind: 'room'; readonly ts: number; readonly roomId: string; readonly label: string }
  | { readonly kind: 'person'; readonly userId: string; readonly name: string }
  | { readonly kind: 'file'; readonly ts: number; readonly fileId: string; readonly path: string }
  | {
      readonly kind: 'base';
      readonly ts: number;
      readonly docId: string;
      readonly update: Uint8Array;
    }
  | {
      readonly kind: 'edit';
      readonly ts: number;
      readonly docId: string;
      readonly userId: string;
      readonly update: Uint8Array;
    };

export function encodeHistoryRecord(record: HistoryRecord): string {
  switch (record.kind) {
    case 'room':
      return JSON.stringify({
        k: 'room',
        ts: record.ts,
        roomId: record.roomId,
        label: record.label,
      });
    case 'person':
      return JSON.stringify({ k: 'person', userId: record.userId, name: record.name });
    case 'file':
      return JSON.stringify({ k: 'file', ts: record.ts, fileId: record.fileId, path: record.path });
    case 'base':
      return JSON.stringify({
        k: 'base',
        ts: record.ts,
        docId: record.docId,
        update: toBase64(record.update),
      });
    case 'edit':
      return JSON.stringify({
        k: 'edit',
        ts: record.ts,
        docId: record.docId,
        userId: record.userId,
        update: toBase64(record.update),
      });
  }
}

function decodeLine(line: string): HistoryRecord | null {
  if (line.length === 0 || line.length > MAX_HISTORY_LINE_LENGTH) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = lineSchema.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  const data = parsed.data;
  switch (data.k) {
    case 'room':
      return { kind: 'room', ts: data.ts, roomId: data.roomId, label: data.label };
    case 'person':
      return { kind: 'person', userId: data.userId, name: data.name };
    case 'file':
      return { kind: 'file', ts: data.ts, fileId: data.fileId, path: data.path };
    case 'base':
      return { kind: 'base', ts: data.ts, docId: data.docId, update: fromBase64(data.update) };
    case 'edit':
      return {
        kind: 'edit',
        ts: data.ts,
        docId: data.docId,
        userId: data.userId,
        update: fromBase64(data.update),
      };
  }
}

function safeDecodeLine(line: string): HistoryRecord | null {
  try {
    return decodeLine(line);
  } catch {
    return null;
  }
}

export function decodeHistory(text: string): HistoryRecord[] {
  return text.split('\n').flatMap((line) => {
    const record = safeDecodeLine(line);
    return record === null ? [] : [record];
  });
}
