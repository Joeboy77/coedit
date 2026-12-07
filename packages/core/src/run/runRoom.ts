import { idSchema } from '@coedit/protocol';
import type * as Y from 'yjs';
import { z } from 'zod';
import { RUN_STATES } from '../files/fileMessages.js';
import { ROOM_MAPS } from '../roomDocument.js';

export const RUN_SOURCES = ['npm', 'task', 'launch', 'setting'] as const;

export const runCommandSchema = z.strictObject({
  label: z.string().trim().min(1).max(120),
  command: z.string().min(1).max(2_000),
  cwd: z.string().max(4_096),
  source: z.enum(RUN_SOURCES),
  state: z.enum(['idle', ...RUN_STATES]),
  startedBy: idSchema.nullable(),
});

export type RunCommand = z.infer<typeof runCommandSchema>;
export type RunSource = (typeof RUN_SOURCES)[number];

export function writeRunCommands(roomDoc: Y.Doc, commands: ReadonlyMap<string, RunCommand>): void {
  const map = roomDoc.getMap<unknown>(ROOM_MAPS.run);
  roomDoc.transact(() => {
    for (const commandId of [...map.keys()]) {
      if (!commands.has(commandId)) {
        map.delete(commandId);
      }
    }
    for (const [commandId, command] of commands) {
      const parsed = runCommandSchema.parse(command);
      if (JSON.stringify(map.get(commandId)) !== JSON.stringify(parsed)) {
        map.set(commandId, parsed);
      }
    }
  });
}

export function readRunCommands(roomDoc: Y.Doc): Map<string, RunCommand> {
  const commands = new Map<string, RunCommand>();
  for (const [commandId, value] of roomDoc.getMap<unknown>(ROOM_MAPS.run)) {
    const parsed = runCommandSchema.safeParse(value);
    if (parsed.success) {
      commands.set(commandId, parsed.data);
    }
  }
  return commands;
}

export function writeRunners(roomDoc: Y.Doc, runners: ReadonlySet<string>): void {
  const map = roomDoc.getMap<unknown>(ROOM_MAPS.runners);
  roomDoc.transact(() => {
    for (const userId of [...map.keys()]) {
      if (!runners.has(userId)) {
        map.delete(userId);
      }
    }
    for (const userId of runners) {
      if (map.get(userId) !== true) {
        map.set(userId, true);
      }
    }
  });
}

export function readRunners(roomDoc: Y.Doc): Set<string> {
  const runners = new Set<string>();
  for (const [userId, value] of roomDoc.getMap<unknown>(ROOM_MAPS.runners)) {
    if (value === true) {
      runners.add(userId);
    }
  }
  return runners;
}
