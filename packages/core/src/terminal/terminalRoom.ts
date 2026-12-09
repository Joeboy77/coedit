import { idSchema } from '@coedit/protocol';
import type * as Y from 'yjs';
import { z } from 'zod';
import { ROOM_MAPS } from '../roomDocument.js';

export const MAX_TERMINAL_LINE = 4_096;
export const MAX_TERMINAL_WRITERS = 50;
export const TERMINAL_BACKLOG_CHARS = 256 * 1024;

const TERMINAL_STATE_KEY = 'state';

export const terminalStateSchema = z.strictObject({
  terminalId: idSchema,
  shell: z.string().trim().min(1).max(80),
  writers: z.array(idSchema).max(MAX_TERMINAL_WRITERS),
  paused: z.boolean(),
  openedAt: z.number().int().nonnegative(),
});

export type TerminalState = z.infer<typeof terminalStateSchema>;

export const terminalLineSchema = z
  .string()
  .max(MAX_TERMINAL_LINE)
  .regex(/^[^\r\n]*$/);

export function readTerminal(roomDoc: Y.Doc): TerminalState | null {
  const parsed = terminalStateSchema.safeParse(
    roomDoc.getMap<unknown>(ROOM_MAPS.terminal).get(TERMINAL_STATE_KEY),
  );
  return parsed.success ? parsed.data : null;
}

export function writeTerminal(roomDoc: Y.Doc, state: TerminalState | null): void {
  const map = roomDoc.getMap<unknown>(ROOM_MAPS.terminal);
  roomDoc.transact(() => {
    for (const key of [...map.keys()]) {
      if (key !== TERMINAL_STATE_KEY || state === null) {
        map.delete(key);
      }
    }
    if (state === null) {
      return;
    }
    const parsed = terminalStateSchema.parse(state);
    if (JSON.stringify(map.get(TERMINAL_STATE_KEY)) !== JSON.stringify(parsed)) {
      map.set(TERMINAL_STATE_KEY, parsed);
    }
  });
}

export function mayType(state: TerminalState | null, userId: string, hostUserId: string): boolean {
  if (state === null) {
    return false;
  }
  return userId === hostUserId || (!state.paused && state.writers.includes(userId));
}
