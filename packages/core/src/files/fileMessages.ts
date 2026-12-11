import { idSchema } from '@coedit/protocol';
import { z } from 'zod';
import { COMMENT_ERRORS, commentOperationSchema } from '../comments/commentRoom.js';
import { LOCK_ERRORS, lockOperationSchema } from '../locks/lockRoom.js';
import {
  MAX_SUGGESTIONS,
  SUGGESTION_ERRORS,
  suggestionOperationSchema,
} from '../suggestions/suggestionRoom.js';
import { portNumberSchema } from '../ports/portRoom.js';
import { terminalLineSchema } from '../terminal/terminalRoom.js';
import { DEBUG_ERRORS, debugOperationSchema } from '../debug/debugRoom.js';
import { AI_ERRORS, aiAskSchema } from '../ai/aiRoom.js';
import {
  CHANGES_CHUNK_BYTES,
  CHANGES_ERRORS,
  MAX_SHARED_CHANGES_BYTES,
} from '../review/reviewChanges.js';

export const MAX_BLOB_BYTES = 2 * 1024 * 1024;
export const MAX_RUN_CELLS = 200;
const MAX_BASE64_LENGTH = Math.ceil(MAX_BLOB_BYTES / 3) * 4;

const requestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);
const pathSchema = z.string().min(1).max(4_096);
const base64Schema = z
  .string()
  .max(MAX_BASE64_LENGTH)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/);

export const PORT_CHUNK_BYTES = 48 * 1024;
export const PORT_CLOSE_REASONS = ['done', 'refused', 'not_shared', 'too_many', 'failed'] as const;
export type PortCloseReason = (typeof PORT_CLOSE_REASONS)[number];
const streamIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);

export const HISTORY_CHUNK_BYTES = 1024 * 1024;
export const MAX_SHARED_HISTORY_BYTES = 64 * 1024 * 1024;
export const HISTORY_ERRORS = ['declined', 'not_recording', 'too_large', 'failed'] as const;
export type HistoryError = (typeof HISTORY_ERRORS)[number];

export const FILE_ERRORS = [
  'not_found',
  'protected',
  'invalid_path',
  'exists',
  'forbidden',
  'too_large',
  'failed',
] as const;

export type FileError = (typeof FILE_ERRORS)[number];

const fsOperationSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('create'),
    path: pathSchema,
    kind: z.enum(['file', 'dir']),
    content: base64Schema.optional(),
  }),
  z.strictObject({ op: z.literal('rename'), from: pathSchema, to: pathSchema }),
  z.strictObject({ op: z.literal('delete'), path: pathSchema }),
]);

export const MAX_RUN_CHUNK_LENGTH = 32_768;
export const RUN_STATES = [
  'running',
  'exited',
  'failed',
  'stopped',
  'denied',
  'unavailable',
] as const;

export type RunState = (typeof RUN_STATES)[number];

const commandIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const runIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);

export const filePayloadSchemas = {
  'doc-open': z.strictObject({ fileId: idSchema }),
  'blob-read': z.strictObject({ requestId: requestIdSchema, fileId: idSchema }),
  'blob-data': z.discriminatedUnion('ok', [
    z.strictObject({ requestId: requestIdSchema, ok: z.literal(true), data: base64Schema }),
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(false),
      error: z.enum(FILE_ERRORS),
    }),
  ]),
  save: z.strictObject({ fileId: idSchema }),
  'fs-op': z.strictObject({ requestId: requestIdSchema, operation: fsOperationSchema }),
  'fs-result': z.discriminatedUnion('ok', [
    z.strictObject({ requestId: requestIdSchema, ok: z.literal(true) }),
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(false),
      error: z.enum(FILE_ERRORS),
    }),
  ]),
  'run-start': z.strictObject({ requestId: requestIdSchema, commandId: commandIdSchema }),
  'run-stop': z.strictObject({ commandId: commandIdSchema }),
  'run-output': z.strictObject({
    commandId: commandIdSchema,
    runId: runIdSchema,
    seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    stream: z.enum(['stdout', 'stderr']),
    chunk: z.string().max(MAX_RUN_CHUNK_LENGTH),
  }),
  'follow-me': z.strictObject({}),
  'history-request': z.strictObject({ requestId: requestIdSchema }),
  'port-open': z.strictObject({ streamId: streamIdSchema, port: portNumberSchema }),
  'port-data': z.strictObject({
    streamId: streamIdSchema,
    data: z
      .string()
      .max(Math.ceil(PORT_CHUNK_BYTES / 3) * 4)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  }),
  'port-close': z.strictObject({ streamId: streamIdSchema, reason: z.enum(PORT_CLOSE_REASONS) }),
  'changes-request': z.strictObject({ requestId: requestIdSchema }),
  'changes-data': z.discriminatedUnion('ok', [
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(true),
      index: z.number().int().nonnegative(),
      total: z
        .number()
        .int()
        .positive()
        .max(MAX_SHARED_CHANGES_BYTES / CHANGES_CHUNK_BYTES),
      data: z
        .string()
        .max(Math.ceil(CHANGES_CHUNK_BYTES / 3) * 4)
        .regex(/^[A-Za-z0-9+/]*={0,2}$/),
    }),
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(false),
      error: z.enum(CHANGES_ERRORS),
    }),
  ]),
  'history-data': z.discriminatedUnion('ok', [
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(true),
      index: z.number().int().nonnegative(),
      total: z
        .number()
        .int()
        .positive()
        .max(MAX_SHARED_HISTORY_BYTES / HISTORY_CHUNK_BYTES),
      data: z
        .string()
        .max(Math.ceil(HISTORY_CHUNK_BYTES / 3) * 4)
        .regex(/^[A-Za-z0-9+/]*={0,2}$/),
    }),
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(false),
      error: z.enum(HISTORY_ERRORS),
    }),
  ]),
  'comment-op': z.strictObject({ requestId: requestIdSchema, operation: commentOperationSchema }),
  'comment-result': z.discriminatedUnion('ok', [
    z.strictObject({ requestId: requestIdSchema, ok: z.literal(true), threadId: idSchema }),
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(false),
      error: z.enum(COMMENT_ERRORS),
    }),
  ]),
  'terminal-input': z.strictObject({ terminalId: idSchema, line: terminalLineSchema }),
  'terminal-output': z.strictObject({
    terminalId: idSchema,
    seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    chunk: z.string().max(MAX_RUN_CHUNK_LENGTH),
  }),
  'lock-op': z.strictObject({ requestId: requestIdSchema, operation: lockOperationSchema }),
  'lock-result': z.discriminatedUnion('ok', [
    z.strictObject({ requestId: requestIdSchema, ok: z.literal(true), lockId: idSchema }),
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(false),
      error: z.enum(LOCK_ERRORS),
    }),
  ]),
  'suggest-op': z.strictObject({
    requestId: requestIdSchema,
    operation: suggestionOperationSchema,
  }),
  'suggest-result': z.discriminatedUnion('ok', [
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(true),
      ids: z.array(idSchema).max(MAX_SUGGESTIONS),
    }),
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(false),
      error: z.enum(SUGGESTION_ERRORS),
    }),
  ]),
  'debug-op': z.strictObject({ requestId: requestIdSchema, operation: debugOperationSchema }),
  'debug-result': z.discriminatedUnion('ok', [
    z.strictObject({ requestId: requestIdSchema, ok: z.literal(true) }),
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(false),
      error: z.enum(DEBUG_ERRORS),
    }),
  ]),
  'debug-output': z.strictObject({
    sessionId: idSchema,
    seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    chunk: z.string().max(MAX_RUN_CHUNK_LENGTH),
  }),
  'ai-ask': z.strictObject({ requestId: requestIdSchema, ask: aiAskSchema }),
  'ai-file': z.strictObject({ requestId: requestIdSchema, id: idSchema, accept: z.boolean() }),
  hand: z.strictObject({ raised: z.boolean() }),
  'copy-sync': z.strictObject({
    copyId: idSchema,
    stateVector: base64Schema,
    answer: z.boolean(),
  }),
  'copy-update': z.strictObject({ copyId: idSchema, update: base64Schema }),
  'cell-run': z.strictObject({
    requestId: requestIdSchema,
    fileId: idSchema,
    cellIds: z.array(idSchema).min(1).max(MAX_RUN_CELLS),
  }),
  'ai-result': z.discriminatedUnion('ok', [
    z.strictObject({ requestId: requestIdSchema, ok: z.literal(true), askId: idSchema }),
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(false),
      error: z.enum(AI_ERRORS),
    }),
  ]),
  'run-state': z.strictObject({
    commandId: commandIdSchema,
    runId: runIdSchema.nullable(),
    requestId: requestIdSchema.nullable(),
    state: z.enum(RUN_STATES),
    exitCode: z.number().int().nullable(),
    startedBy: idSchema.nullable(),
  }),
} as const;

export type FileMessageType = keyof typeof filePayloadSchemas;
export type FilePayload<T extends FileMessageType> = z.infer<(typeof filePayloadSchemas)[T]>;
export type FsOperation = z.infer<typeof fsOperationSchema>;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function isFileMessageType(type: string): type is FileMessageType {
  return type in filePayloadSchemas;
}

export function encodeFilePayload<T extends FileMessageType>(
  type: T,
  payload: FilePayload<T>,
): Uint8Array {
  return encoder.encode(JSON.stringify(filePayloadSchemas[type].parse(payload)));
}

export function decodeFilePayload<T extends FileMessageType>(
  type: T,
  bytes: Uint8Array,
): FilePayload<T> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
  const result = filePayloadSchemas[type].safeParse(parsed);
  return result.success ? (result.data as FilePayload<T>) : null;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
}
