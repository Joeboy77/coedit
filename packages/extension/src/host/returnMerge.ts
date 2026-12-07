import {
  applyStored,
  fromBase64,
  LOCAL_ORIGIN,
  REMOTE_ORIGIN,
  toBase64,
  type StoredState,
} from '@coedit/core';
import * as Y from 'yjs';
import { z } from 'zod';
import { diffEdits, mapEdits, type TextEdit } from '../binding/textEdits.js';

export const MAX_LEAVE_STATE_BYTES = 256 * 1_048_576;

export interface LeftFile {
  readonly fileId: string;
  readonly path: string;
  readonly state: Uint8Array;
  readonly disk: string;
}

export type ReturnChange = 'unchanged' | 'guests' | 'host' | 'both';

export interface MergeInput {
  readonly fileId: string;
  readonly path: string;
  readonly left: LeftFile | null;
  readonly stored: StoredState;
  readonly disk: string;
}

export interface MergedFile {
  readonly fileId: string;
  readonly path: string;
  readonly doc: Y.Doc;
  readonly disk: string;
  readonly merged: string;
  readonly change: ReturnChange;
}

export interface ReturnSummary {
  readonly changedFiles: number;
  readonly guestFiles: number;
  readonly bothFiles: number;
  readonly changes: number;
}

function applyEditsToText(text: Y.Text, edits: readonly TextEdit[]): void {
  for (const edit of [...edits].reverse()) {
    if (edit.deleteLength > 0) {
      text.delete(edit.offset, edit.deleteLength);
    }
    if (edit.insertText.length > 0) {
      text.insert(edit.offset, edit.insertText);
    }
  }
}

function changeOf(guests: boolean, host: boolean): ReturnChange {
  if (guests && host) {
    return 'both';
  }
  if (guests) {
    return 'guests';
  }
  return host ? 'host' : 'unchanged';
}

export function mergeOnReturn(input: MergeInput): MergedFile {
  const doc = new Y.Doc({ guid: input.fileId });
  const text = doc.getText('content');
  const { left } = input;
  let hostChanged = false;
  if (left !== null) {
    Y.applyUpdate(doc, left.state, REMOTE_ORIGIN);
    const atLeave = text.toJSON();
    if (input.disk !== left.disk) {
      const hostEdits = mapEdits(diffEdits(left.disk, input.disk), diffEdits(left.disk, atLeave));
      doc.transact(() => {
        applyEditsToText(text, hostEdits);
      }, LOCAL_ORIGIN);
      hostChanged = true;
    }
  }
  const beforeStored = text.toJSON();
  applyStored(doc, input.stored);
  const merged = text.toJSON();
  const guestsChanged = left === null ? merged !== input.disk : merged !== beforeStored;
  return {
    fileId: input.fileId,
    path: input.path,
    doc,
    disk: input.disk,
    merged,
    change: changeOf(guestsChanged, hostChanged),
  };
}

export function summarizeReturn(
  files: readonly MergedFile[],
  storedUpdates: number,
): ReturnSummary {
  const changed = files.filter((file) => file.change === 'guests' || file.change === 'both');
  return {
    changedFiles: changed.length,
    guestFiles: changed.filter((file) => file.change === 'guests').length,
    bothFiles: changed.filter((file) => file.change === 'both').length,
    changes: storedUpdates,
  };
}

const leaveSchema = z.strictObject({
  version: z.literal(1),
  roomId: z.string().min(1),
  savedAt: z.number().int().nonnegative(),
  files: z.array(
    z.strictObject({
      fileId: z.string().min(1),
      path: z.string().min(1),
      state: z.string(),
      disk: z.string(),
    }),
  ),
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function decodeState(text: string): Uint8Array | null {
  try {
    return fromBase64(text);
  } catch {
    return null;
  }
}

export function encodeLeaveState(
  roomId: string,
  files: readonly LeftFile[],
  now: number,
): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      version: 1,
      roomId,
      savedAt: now,
      files: files.map((file) => ({
        fileId: file.fileId,
        path: file.path,
        state: toBase64(file.state),
        disk: file.disk,
      })),
    }),
  );
}

export function decodeLeaveState(roomId: string, bytes: Uint8Array): Map<string, LeftFile> {
  const files = new Map<string, LeftFile>();
  if (bytes.byteLength > MAX_LEAVE_STATE_BYTES) {
    return files;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return files;
  }
  const result = leaveSchema.safeParse(parsed);
  if (!result.success || result.data.roomId !== roomId) {
    return files;
  }
  for (const file of result.data.files) {
    const state = decodeState(file.state);
    if (state !== null) {
      files.set(file.fileId, { fileId: file.fileId, path: file.path, state, disk: file.disk });
    }
  }
  return files;
}
