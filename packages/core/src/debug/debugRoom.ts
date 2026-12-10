import { idSchema } from '@coedit/protocol';
import type * as Y from 'yjs';
import { z } from 'zod';
import { ROOM_MAPS } from '../roomDocument.js';

export const MAX_DEBUG_FRAMES = 50;
export const MAX_DEBUG_SCOPES = 10;
export const MAX_DEBUG_VARIABLES = 100;
export const MAX_DEBUG_VALUE = 1_000;
export const MAX_DEBUG_NAME = 200;
export const MAX_BREAKPOINTS = 200;
export const MAX_DEBUGGERS = 50;
export const MAX_LINE = 10_000_000;

export const DEBUG_ACTIONS = ['continue', 'next', 'stepIn', 'stepOut', 'pause'] as const;
export const DEBUG_ERRORS = [
  'no_session',
  'forbidden',
  'not_shared',
  'not_stopped',
  'too_many',
  'failed',
] as const;

const STATE_KEY = 'state';
const BREAKPOINTS_KEY = 'breakpoints';
const DEBUGGERS_KEY = 'debuggers';

const nameSchema = z.string().max(MAX_DEBUG_NAME);
const lineSchema = z.number().int().min(1).max(MAX_LINE);

export const debugFrameSchema = z.strictObject({
  name: nameSchema,
  fileId: idSchema.nullable(),
  line: lineSchema,
  column: lineSchema,
});

export const debugVariableSchema = z.strictObject({
  name: nameSchema,
  value: z.string().max(MAX_DEBUG_VALUE),
  type: nameSchema.nullable(),
});

export const debugScopeSchema = z.strictObject({
  name: nameSchema,
  variables: z.array(debugVariableSchema).max(MAX_DEBUG_VARIABLES),
  more: z.boolean(),
});

export const debugStateSchema = z.strictObject({
  sessionId: idSchema,
  name: z.string().trim().min(1).max(MAX_DEBUG_NAME),
  type: z.string().max(80),
  status: z.enum(['running', 'stopped']),
  reason: z.string().max(80).nullable(),
  frames: z.array(debugFrameSchema).max(MAX_DEBUG_FRAMES),
  scopes: z.array(debugScopeSchema).max(MAX_DEBUG_SCOPES),
  hidden: z.boolean(),
  startedAt: z.number().int().nonnegative(),
});

export const sharedBreakpointSchema = z.strictObject({
  fileId: idSchema,
  line: lineSchema,
  enabled: z.boolean(),
  conditional: z.boolean(),
});

export const debugOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('step'), sessionId: idSchema, action: z.enum(DEBUG_ACTIONS) }),
  z.strictObject({ kind: z.literal('add-breakpoint'), fileId: idSchema, line: lineSchema }),
  z.strictObject({ kind: z.literal('remove-breakpoint'), fileId: idSchema, line: lineSchema }),
]);

export type DebugFrame = z.infer<typeof debugFrameSchema>;
export type DebugVariable = z.infer<typeof debugVariableSchema>;
export type DebugScope = z.infer<typeof debugScopeSchema>;
export type DebugState = z.infer<typeof debugStateSchema>;
export type SharedBreakpoint = z.infer<typeof sharedBreakpointSchema>;
export type DebugAction = (typeof DEBUG_ACTIONS)[number];
export type DebugError = (typeof DEBUG_ERRORS)[number];
export type DebugOperation = z.infer<typeof debugOperationSchema>;
export type DebugOutcome = { ok: true } | { ok: false; error: DebugError };

export interface DebugRoomState {
  readonly state: DebugState | null;
  readonly breakpoints: readonly SharedBreakpoint[];
  readonly debuggers: readonly string[];
}

export function readDebugState(roomDoc: Y.Doc): DebugState | null {
  const parsed = debugStateSchema.safeParse(
    roomDoc.getMap<unknown>(ROOM_MAPS.debug).get(STATE_KEY),
  );
  return parsed.success ? parsed.data : null;
}

export function readBreakpoints(roomDoc: Y.Doc): SharedBreakpoint[] {
  const parsed = z
    .array(sharedBreakpointSchema)
    .max(MAX_BREAKPOINTS)
    .safeParse(roomDoc.getMap<unknown>(ROOM_MAPS.debug).get(BREAKPOINTS_KEY));
  return parsed.success ? parsed.data : [];
}

export function readDebuggers(roomDoc: Y.Doc): Set<string> {
  const parsed = z
    .array(idSchema)
    .max(MAX_DEBUGGERS)
    .safeParse(roomDoc.getMap<unknown>(ROOM_MAPS.debug).get(DEBUGGERS_KEY));
  return new Set(parsed.success ? parsed.data : []);
}

export function writeDebugRoom(roomDoc: Y.Doc, room: DebugRoomState): void {
  const map = roomDoc.getMap<unknown>(ROOM_MAPS.debug);
  const values: Record<string, unknown> = {
    [BREAKPOINTS_KEY]: z.array(sharedBreakpointSchema).max(MAX_BREAKPOINTS).parse(room.breakpoints),
    [DEBUGGERS_KEY]: z.array(idSchema).max(MAX_DEBUGGERS).parse(room.debuggers),
  };
  if (room.state !== null) {
    values[STATE_KEY] = debugStateSchema.parse(room.state);
  }
  roomDoc.transact(() => {
    for (const key of [...map.keys()]) {
      if (!(key in values)) {
        map.delete(key);
      }
    }
    for (const [key, value] of Object.entries(values)) {
      if (JSON.stringify(map.get(key)) !== JSON.stringify(value)) {
        map.set(key, value);
      }
    }
  });
}

export function mayDebug(
  debuggers: ReadonlySet<string>,
  userId: string,
  hostUserId: string,
): boolean {
  return userId === hostUserId || debuggers.has(userId);
}

export function stoppedFrame(state: DebugState | null): DebugFrame | null {
  return state?.status === 'stopped' ? (state.frames[0] ?? null) : null;
}

export function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}
