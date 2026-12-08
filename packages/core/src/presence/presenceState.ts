import { idSchema } from '@coedit/protocol';
import { z } from 'zod';

const itemIdSchema = z.strictObject({
  client: z.number().int().nonnegative(),
  clock: z.number().int().nonnegative(),
});

export const relativePositionSchema = z.strictObject({
  type: itemIdSchema.nullable().optional(),
  tname: z.string().max(256).nullable().optional(),
  item: itemIdSchema.nullable().optional(),
  assoc: z.number().int().optional(),
});

const rangeSchema = z.strictObject({
  anchor: relativePositionSchema,
  head: relativePositionSchema,
});

export const MAX_SELECTIONS = 64;

export const presenceStateSchema = z.strictObject({
  user: z.strictObject({
    id: idSchema,
    name: z.string().trim().min(1).max(64),
  }),
  fileId: idSchema.nullable(),
  selections: z.array(rangeSchema).max(MAX_SELECTIONS),
  visible: z
    .strictObject({ start: relativePositionSchema, end: relativePositionSchema })
    .nullable(),
  following: idSchema.nullable(),
  typingAt: z.number().int().nonnegative().nullable(),
  rttMs: z.number().int().nonnegative().max(600_000).nullable().optional(),
});

export type RelativePositionJson = z.infer<typeof relativePositionSchema>;
export type PresenceRange = z.infer<typeof rangeSchema>;
export type PresenceState = z.infer<typeof presenceStateSchema>;
