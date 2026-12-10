import { idSchema, type Role } from '@coedit/protocol';
import type * as Y from 'yjs';
import { z } from 'zod';
import { presenceStateSchema } from '../presence/presenceState.js';
import { ROOM_MAPS } from '../roomDocument.js';

export const MAX_AI_ASK = 4_000;
export const MAX_AI_TEXT = 20_000;
export const MAX_AI_MESSAGES = 100;
export const MAX_AI_SUGGESTIONS = 50;
export const AI_REQUESTS_PER_HOUR = 20;
export const AI_RATE_WINDOW_MS = 60 * 60 * 1_000;

export const AI_ASKERS = ['host', 'editors', 'everyone'] as const;
export const AI_ERRORS = [
  'no_ai',
  'forbidden',
  'busy',
  'rate_limited',
  'too_long',
  'not_found',
  'failed',
] as const;
export const AI_MESSAGE_KINDS = ['ask', 'reply', 'error', 'notice'] as const;
export const AI_FILE_KINDS = ['create', 'delete', 'rename'] as const;
export const MAX_AI_FILE_CHANGES = 50;
export const MAX_AI_FILE_CONTENT = 100_000;

const STATE_KEY = 'state';
const FILES_KEY = 'files';

const aiPathSchema = z.string().min(1).max(4_096);

export const aiFileChangeSchema = z.strictObject({
  kind: z.enum(AI_FILE_KINDS),
  path: aiPathSchema,
  to: aiPathSchema.nullable(),
  content: z.string().max(MAX_AI_FILE_CONTENT).nullable(),
  askId: idSchema,
  at: z.number().int().nonnegative(),
});

const aiFilesSchema = z
  .record(idSchema, aiFileChangeSchema)
  .refine((files) => Object.keys(files).length <= MAX_AI_FILE_CHANGES, {
    error: 'too many file changes',
  });

export const aiLinesSchema = z
  .strictObject({
    start: z.number().int().min(1).max(10_000_000),
    end: z.number().int().min(1).max(10_000_000),
  })
  .refine((lines) => lines.end >= lines.start, { error: 'end must not be before start' });

export const aiStateSchema = z.strictObject({
  aiId: idSchema,
  name: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(120),
  direct: z.boolean(),
  askers: z.enum(AI_ASKERS),
  busy: z.boolean(),
  presence: presenceStateSchema.nullable(),
  joinedAt: z.number().int().nonnegative(),
});

export const aiMessageSchema = z.strictObject({
  kind: z.enum(AI_MESSAGE_KINDS),
  authorId: idSchema,
  name: z.string().trim().min(1).max(64),
  text: z.string().min(1).max(MAX_AI_TEXT),
  at: z.number().int().nonnegative(),
  askId: idSchema,
  fileId: idSchema.nullable(),
  suggestionIds: z.array(idSchema).max(MAX_AI_SUGGESTIONS),
});

export const aiAskSchema = z.strictObject({
  text: z.string().trim().min(1).max(MAX_AI_ASK),
  fileId: idSchema.nullable(),
  lines: aiLinesSchema.nullable(),
});

export type AiState = z.infer<typeof aiStateSchema>;
export type AiFileChange = z.infer<typeof aiFileChangeSchema>;
export type AiMessage = z.infer<typeof aiMessageSchema>;
export type AiAskInput = z.infer<typeof aiAskSchema>;
export type AiLines = z.infer<typeof aiLinesSchema>;
export type AiAskers = (typeof AI_ASKERS)[number];
export type AiError = (typeof AI_ERRORS)[number];
export type AiOutcome = { ok: true; askId: string } | { ok: false; error: AiError };

export function readAiState(roomDoc: Y.Doc): AiState | null {
  const parsed = aiStateSchema.safeParse(roomDoc.getMap<unknown>(ROOM_MAPS.ai).get(STATE_KEY));
  return parsed.success ? parsed.data : null;
}

export function readAiFiles(roomDoc: Y.Doc): Map<string, AiFileChange> {
  const parsed = aiFilesSchema.safeParse(roomDoc.getMap<unknown>(ROOM_MAPS.ai).get(FILES_KEY));
  return new Map(parsed.success ? Object.entries(parsed.data) : []);
}

export function describeFileChange(change: Pick<AiFileChange, 'kind' | 'path' | 'to'>): string {
  switch (change.kind) {
    case 'create':
      return `create ${change.path}`;
    case 'delete':
      return `delete ${change.path}`;
    case 'rename':
      return `rename ${change.path} to ${change.to ?? '?'}`;
  }
}

export function readAiMessages(roomDoc: Y.Doc): [string, AiMessage][] {
  const messages: [string, AiMessage][] = [];
  for (const [id, value] of roomDoc.getMap<unknown>(ROOM_MAPS.aiChat)) {
    const parsed = aiMessageSchema.safeParse(value);
    if (parsed.success && idSchema.safeParse(id).success) {
      messages.push([id, parsed.data]);
    }
  }
  return messages.sort(([leftId, left], [rightId, right]) =>
    left.at === right.at ? leftId.localeCompare(rightId) : left.at - right.at,
  );
}

export function writeAiRoom(
  roomDoc: Y.Doc,
  state: AiState | null,
  messages: ReadonlyMap<string, AiMessage>,
  files: ReadonlyMap<string, AiFileChange> = new Map(),
): void {
  const stateMap = roomDoc.getMap<unknown>(ROOM_MAPS.ai);
  const chatMap = roomDoc.getMap<unknown>(ROOM_MAPS.aiChat);
  roomDoc.transact(() => {
    for (const key of [...stateMap.keys()]) {
      if ((key !== STATE_KEY && key !== FILES_KEY) || state === null) {
        stateMap.delete(key);
      }
    }
    if (state !== null) {
      const parsed = aiStateSchema.parse(state);
      if (JSON.stringify(stateMap.get(STATE_KEY)) !== JSON.stringify(parsed)) {
        stateMap.set(STATE_KEY, parsed);
      }
      const shared = aiFilesSchema.parse(Object.fromEntries(files));
      if (JSON.stringify(stateMap.get(FILES_KEY)) !== JSON.stringify(shared)) {
        stateMap.set(FILES_KEY, shared);
      }
    }
    for (const id of [...chatMap.keys()]) {
      if (!messages.has(id)) {
        chatMap.delete(id);
      }
    }
    for (const [id, message] of messages) {
      const parsed = aiMessageSchema.parse(message);
      if (JSON.stringify(chatMap.get(id)) !== JSON.stringify(parsed)) {
        chatMap.set(id, parsed);
      }
    }
  });
}

export function mayAsk(
  state: AiState | null,
  userId: string,
  hostUserId: string,
  role: Role | null,
  suggesting: boolean,
): boolean {
  if (state === null || role === null) {
    return false;
  }
  if (userId === hostUserId) {
    return true;
  }
  switch (state.askers) {
    case 'host':
      return false;
    case 'editors':
      return role === 'editor' || suggesting;
    case 'everyone':
      return true;
  }
}

export function aiName(model: string): string {
  const trimmed = model.trim().slice(0, 59).trim();
  return `${trimmed.length === 0 ? 'Assistant' : trimmed} (AI)`;
}

export class RateLimit {
  private readonly times = new Map<string, number[]>();

  constructor(
    private readonly limit: () => number,
    private readonly windowMs = AI_RATE_WINDOW_MS,
  ) {}

  take(userId: string, now: number): boolean {
    const recent = (this.times.get(userId) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.limit()) {
      this.times.set(userId, recent);
      return false;
    }
    recent.push(now);
    this.times.set(userId, recent);
    return true;
  }
}
