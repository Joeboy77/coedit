import { z } from 'zod';

export const SERVER_ID = '$server';

export const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const senderSchema = z.union([idSchema, z.literal(SERVER_ID)]);
