import { idSchema } from '@coedit/protocol';
import * as Y from 'yjs';
import { z } from 'zod';
import { ROOM_MAPS } from '../roomDocument.js';

export const MAX_EXERCISE_FILES = 20;
export const MAX_STUDENTS = 200;
export const MAX_COPY_CHARS = 500_000;
export const MAX_COPY_NOTES = 200;
export const MAX_NOTE_CHARS = 2_000;
export const INTERVIEW_DURATIONS_MINUTES = [30, 45, 60, 90] as const;

const STATE_KEY = 'state';
const NOTES_KEY = 'notes';
export const COPY_TEXT_KEY = 'content';

const pathSchema = z.string().min(1).max(4_096);

export const exerciseSchema = z.strictObject({
  id: idSchema,
  name: z.string().trim().min(1).max(80),
  paths: z.array(pathSchema).min(1).max(MAX_EXERCISE_FILES),
  startedAt: z.number().int().nonnegative(),
  collectedAt: z.number().int().nonnegative().nullable(),
  copies: z
    .record(idSchema, z.record(pathSchema, idSchema))
    .refine((copies) => Object.keys(copies).length <= MAX_STUDENTS, {
      error: 'too many students',
    }),
});

export const classroomStateSchema = z.strictObject({
  hands: z
    .record(idSchema, z.number().int().nonnegative())
    .refine((hands) => Object.keys(hands).length <= MAX_STUDENTS, { error: 'too many hands' }),
  exercise: exerciseSchema.nullable(),
});

export const interviewStateSchema = z
  .strictObject({
    startedAt: z.number().int().nonnegative(),
    durationMs: z
      .number()
      .int()
      .positive()
      .max(24 * 60 * 60_000)
      .nullable(),
    endedAt: z.number().int().nonnegative().nullable(),
  })
  .refine((state) => state.endedAt === null || state.endedAt >= state.startedAt, {
    error: 'an interview cannot end before it starts',
  });

export const copyNoteSchema = z.strictObject({
  id: idSchema,
  line: z.number().int().min(1).max(10_000_000),
  body: z.string().trim().min(1).max(MAX_NOTE_CHARS),
  name: z.string().trim().min(1).max(64),
  authorId: idSchema,
  at: z.number().int().nonnegative(),
});

export type Exercise = z.infer<typeof exerciseSchema>;
export type ClassroomState = z.infer<typeof classroomStateSchema>;
export type InterviewState = z.infer<typeof interviewStateSchema>;
export type CopyNote = z.infer<typeof copyNoteSchema>;

function readState<T>(roomDoc: Y.Doc, map: string, schema: z.ZodType<T>): T | null {
  const parsed = schema.safeParse(roomDoc.getMap<unknown>(map).get(STATE_KEY));
  return parsed.success ? parsed.data : null;
}

function writeState<T>(roomDoc: Y.Doc, map: string, schema: z.ZodType<T>, state: T | null): void {
  const shared = roomDoc.getMap<unknown>(map);
  roomDoc.transact(() => {
    for (const key of [...shared.keys()]) {
      if (key !== STATE_KEY || state === null) {
        shared.delete(key);
      }
    }
    if (state !== null) {
      const parsed = schema.parse(state);
      if (JSON.stringify(shared.get(STATE_KEY)) !== JSON.stringify(parsed)) {
        shared.set(STATE_KEY, parsed);
      }
    }
  });
}

export function readClassroom(roomDoc: Y.Doc): ClassroomState | null {
  return readState(roomDoc, ROOM_MAPS.classroom, classroomStateSchema);
}

export function writeClassroom(roomDoc: Y.Doc, state: ClassroomState | null): void {
  writeState(roomDoc, ROOM_MAPS.classroom, classroomStateSchema, state);
}

export function readInterview(roomDoc: Y.Doc): InterviewState | null {
  return readState(roomDoc, ROOM_MAPS.interview, interviewStateSchema);
}

export function writeInterview(roomDoc: Y.Doc, state: InterviewState | null): void {
  writeState(roomDoc, ROOM_MAPS.interview, interviewStateSchema, state);
}

export function copyText(doc: Y.Doc): Y.Text {
  return doc.getText(COPY_TEXT_KEY);
}

export function readCopyNotes(doc: Y.Doc): CopyNote[] {
  const notes: CopyNote[] = [];
  for (const value of doc.getArray<unknown>(NOTES_KEY).toArray()) {
    const parsed = copyNoteSchema.safeParse(value);
    if (parsed.success) {
      notes.push(parsed.data);
    }
  }
  return notes.slice(0, MAX_COPY_NOTES);
}

export function addCopyNote(doc: Y.Doc, note: CopyNote): boolean {
  const notes = doc.getArray<unknown>(NOTES_KEY);
  if (notes.length >= MAX_COPY_NOTES) {
    return false;
  }
  notes.push([copyNoteSchema.parse(note)]);
  return true;
}

export function remainingMs(state: InterviewState, now: number): number | null {
  if (state.durationMs === null) {
    return null;
  }
  const end = state.endedAt ?? now;
  return state.startedAt + state.durationMs - end;
}

export function elapsedMs(state: InterviewState, now: number): number {
  return Math.max(0, (state.endedAt ?? now) - state.startedAt);
}

export function clockText(ms: number): string {
  const negative = ms < 0;
  const total = Math.floor(Math.abs(ms) / 1_000);
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  const pad = (value: number): string => String(value).padStart(2, '0');
  const body =
    hours > 0
      ? `${String(hours)}:${pad(minutes)}:${pad(seconds)}`
      : `${pad(minutes)}:${pad(seconds)}`;
  return negative ? `-${body}` : body;
}

export function newCopyDoc(content: string): Y.Doc {
  const doc = new Y.Doc();
  copyText(doc).insert(0, content.slice(0, MAX_COPY_CHARS));
  return doc;
}

export function interviewTimerText(state: InterviewState, now: number): string {
  const left = remainingMs(state, now);
  if (state.endedAt !== null) {
    return `Interview ended after ${clockText(elapsedMs(state, now))}`;
  }
  if (left === null) {
    return `Interview ${clockText(elapsedMs(state, now))}`;
  }
  return left >= 0 ? `Interview ${clockText(left)} left` : `Interview over by ${clockText(-left)}`;
}
