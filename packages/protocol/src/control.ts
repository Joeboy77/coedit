import { z } from 'zod';
import { idSchema } from './ids.js';
import type { ControlType } from './messageTypes.js';

const controlSchemas = {
  hello: z.strictObject({
    protocolVersion: z.number().int().positive(),
    clientVersion: z.string().min(1).max(64),
  }),
  welcome: z.strictObject({
    participants: z.array(idSchema).max(1_000),
  }),
  'participant-joined': z.strictObject({ userId: idSchema }),
  'participant-left': z.strictObject({ userId: idSchema }),
} as const satisfies Record<ControlType, z.ZodType>;

export type ControlBody<T extends ControlType> = z.infer<(typeof controlSchemas)[T]>;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function encodeControlBody<T extends ControlType>(
  type: T,
  body: ControlBody<T>,
): Uint8Array {
  return textEncoder.encode(JSON.stringify(controlSchemas[type].parse(body)));
}

export function decodeControlBody<T extends ControlType>(
  type: T,
  bytes: Uint8Array,
): ControlBody<T> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bytes));
  } catch {
    return null;
  }
  const result = controlSchemas[type].safeParse(parsed);
  return result.success ? (result.data as ControlBody<T>) : null;
}
