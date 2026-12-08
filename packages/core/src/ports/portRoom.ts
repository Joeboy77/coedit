import type * as Y from 'yjs';
import { z } from 'zod';
import { ROOM_MAPS } from '../roomDocument.js';

export const MAX_SHARED_PORTS = 20;

export const portNumberSchema = z.number().int().min(1).max(65_535);

export const sharedPortSchema = z.strictObject({
  port: portNumberSchema,
  label: z.string().trim().max(80),
});

export type SharedPort = z.infer<typeof sharedPortSchema>;

export function readSharedPorts(roomDoc: Y.Doc): Map<number, SharedPort> {
  const ports = new Map<number, SharedPort>();
  for (const [key, value] of roomDoc.getMap<unknown>(ROOM_MAPS.ports)) {
    const parsed = sharedPortSchema.safeParse(value);
    if (parsed.success && String(parsed.data.port) === key && ports.size < MAX_SHARED_PORTS) {
      ports.set(parsed.data.port, parsed.data);
    }
  }
  return ports;
}

export function writeSharedPorts(roomDoc: Y.Doc, ports: ReadonlyMap<number, SharedPort>): void {
  const map = roomDoc.getMap<unknown>(ROOM_MAPS.ports);
  roomDoc.transact(() => {
    for (const key of [...map.keys()]) {
      if (!ports.has(Number(key))) {
        map.delete(key);
      }
    }
    for (const shared of ports.values()) {
      const parsed = sharedPortSchema.parse(shared);
      if (JSON.stringify(map.get(String(parsed.port))) !== JSON.stringify(parsed)) {
        map.set(String(parsed.port), parsed);
      }
    }
  });
}
