import { z } from 'zod';
import { idSchema } from './ids.js';
import { guestRoleSchema, roleSchema } from './roles.js';
import type { ControlType } from './messageTypes.js';

export const MAX_TOKEN_LENGTH = 2_048;

const tokenSchema = z.string().min(1).max(MAX_TOKEN_LENGTH);

export const credentialSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('host'), hostToken: tokenSchema }),
  z.strictObject({ kind: z.literal('invite'), inviteToken: tokenSchema }),
]);

export type Credential = z.infer<typeof credentialSchema>;

export const githubAccountSchema = z.strictObject({
  login: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/),
  avatarUrl: z.url({ protocol: /^https$/ }).max(512),
});

export const profileSchema = z.strictObject({
  name: z.string().trim().min(1).max(64),
  github: githubAccountSchema.nullable(),
});

export type GitHubAccount = z.infer<typeof githubAccountSchema>;
export type Profile = z.infer<typeof profileSchema>;

const memberSchema = z.strictObject({
  userId: idSchema,
  role: roleSchema,
  profile: profileSchema,
});
const roleChangeSchema = z.strictObject({ userId: idSchema, role: roleSchema });

export const MAX_STORED_ENVELOPE_CHARS = 6_000_000;
export const MAX_STORE_UPDATES_PER_MESSAGE = 10_000;

const storedEnvelopeSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(MAX_STORED_ENVELOPE_CHARS);
const storeSeqSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const controlSchemas = {
  hello: z.strictObject({
    protocolVersion: z.number().int().positive(),
    clientVersion: z.string().min(1).max(64),
    token: tokenSchema,
    credential: credentialSchema,
  }),
  'join-decision': z.strictObject({
    userId: idSchema,
    accept: z.boolean(),
    role: guestRoleSchema,
  }),
  'role-set': z.strictObject({ userId: idSchema, role: guestRoleSchema }),
  remove: z.strictObject({ userId: idSchema }),
  welcome: z.strictObject({
    role: roleSchema,
    participants: z.array(memberSchema).max(1_000),
  }),
  'participant-joined': memberSchema,
  'participant-left': z.strictObject({ userId: idSchema }),
  'join-pending': z.strictObject({ timeoutMs: z.number().int().positive() }),
  'join-request': z.strictObject({ userId: idSchema, profile: profileSchema }),
  'join-cancelled': z.strictObject({ userId: idSchema }),
  goodbye: z.strictObject({
    code: z.number().int().min(1000).max(4999),
    reason: z.string().max(123),
  }),
  'role-changed': roleChangeSchema,
  'store-read': z.strictObject({ docId: idSchema }),
  'store-snapshot': z.strictObject({
    docId: idSchema,
    coversSeq: storeSeqSchema,
    envelope: storedEnvelopeSchema,
  }),
  'store-doc': z.strictObject({
    docId: idSchema,
    available: z.boolean(),
    snapshotSeq: storeSeqSchema,
    snapshot: storedEnvelopeSchema.nullable(),
    updates: z
      .array(z.strictObject({ seq: storeSeqSchema, envelope: storedEnvelopeSchema }))
      .max(MAX_STORE_UPDATES_PER_MESSAGE),
    done: z.boolean(),
  }),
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
