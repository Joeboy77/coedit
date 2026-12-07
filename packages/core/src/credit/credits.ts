import type * as Y from 'yjs';
import { z } from 'zod';
import { ROOM_MAPS } from '../roomDocument.js';

export const MAX_CREDIT_EMAIL_LENGTH = 254;

export const creditEmailSchema = z
  .string()
  .trim()
  .max(MAX_CREDIT_EMAIL_LENGTH)
  .regex(/^[^\s@<>,;"]+@[^\s@<>,;".]+(\.[^\s@<>,;".]+)+$/);

export const creditSchema = z.strictObject({
  name: z.string().trim().min(1).max(64),
  email: creditEmailSchema.nullable(),
});

export type Credit = z.infer<typeof creditSchema>;

export function isCreditEmail(value: string): boolean {
  return creditEmailSchema.safeParse(value).success;
}

export function writeCredit(roomDoc: Y.Doc, userId: string, credit: Credit): void {
  roomDoc.getMap<unknown>(ROOM_MAPS.users).set(userId, creditSchema.parse(credit));
}

export function readCredits(roomDoc: Y.Doc): Map<string, Credit> {
  const credits = new Map<string, Credit>();
  for (const [userId, value] of roomDoc.getMap<unknown>(ROOM_MAPS.users)) {
    const parsed = creditSchema.safeParse(value);
    if (parsed.success) {
      credits.set(userId, parsed.data);
    }
  }
  return credits;
}
