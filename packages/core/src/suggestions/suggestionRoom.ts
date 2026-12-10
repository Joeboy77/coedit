import { idSchema, type Role } from '@coedit/protocol';
import type * as Y from 'yjs';
import { z } from 'zod';
import { relativePositionSchema } from '../presence/presenceState.js';
import { ROOM_MAPS } from '../roomDocument.js';

export const MAX_SUGGESTIONS = 500;
export const MAX_SUGGESTIONS_PER_FILE = 100;
export const MAX_SUGGESTION_TEXT = 100_000;

export const SUGGESTION_ERRORS = [
  'not_found',
  'forbidden',
  'too_many',
  'stale',
  'invalid_range',
] as const;
export type SuggestionError = (typeof SUGGESTION_ERRORS)[number];

const suggestionTextSchema = z.string().max(MAX_SUGGESTION_TEXT);

export const draftSuggestionSchema = z.strictObject({
  id: idSchema,
  start: relativePositionSchema,
  end: relativePositionSchema,
  insert: suggestionTextSchema,
  original: suggestionTextSchema,
});

export const suggestionSchema = z.strictObject({
  authorId: idSchema,
  name: z.string().trim().min(1).max(64),
  fileId: idSchema,
  start: relativePositionSchema,
  end: relativePositionSchema,
  insert: suggestionTextSchema,
  original: suggestionTextSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

const idListSchema = z.array(idSchema).min(1).max(MAX_SUGGESTIONS);

export const suggestionOperationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('set'),
    fileId: idSchema,
    suggestions: z.array(draftSuggestionSchema).max(MAX_SUGGESTIONS_PER_FILE),
  }),
  z.strictObject({ kind: z.literal('accept'), ids: idListSchema }),
  z.strictObject({ kind: z.literal('reject'), ids: idListSchema }),
]);

export const suggesterSchema = z.strictObject({ byRoom: z.boolean() });

export type Suggestion = z.infer<typeof suggestionSchema>;
export type DraftSuggestion = z.infer<typeof draftSuggestionSchema>;
export type SuggestionOperation = z.infer<typeof suggestionOperationSchema>;
export type Suggester = z.infer<typeof suggesterSchema>;

export type SuggestionOutcome =
  | { readonly ok: true; readonly ids: string[] }
  | { readonly ok: false; readonly error: SuggestionError };

export interface SuggestionActor {
  readonly userId: string;
  readonly name: string;
  readonly role: Role;
  readonly suggesting: boolean;
}

export function readSuggestions(roomDoc: Y.Doc): Map<string, Suggestion> {
  const suggestions = new Map<string, Suggestion>();
  for (const [id, value] of roomDoc.getMap<unknown>(ROOM_MAPS.suggestions)) {
    const parsed = suggestionSchema.safeParse(value);
    if (parsed.success && idSchema.safeParse(id).success && suggestions.size < MAX_SUGGESTIONS) {
      suggestions.set(id, parsed.data);
    }
  }
  return suggestions;
}

export function writeSuggestions(
  roomDoc: Y.Doc,
  suggestions: ReadonlyMap<string, Suggestion>,
): void {
  const map = roomDoc.getMap<unknown>(ROOM_MAPS.suggestions);
  roomDoc.transact(() => {
    for (const id of [...map.keys()]) {
      if (!suggestions.has(id)) {
        map.delete(id);
      }
    }
    for (const [id, suggestion] of suggestions) {
      const parsed = suggestionSchema.parse(suggestion);
      if (JSON.stringify(map.get(id)) !== JSON.stringify(parsed)) {
        map.set(id, parsed);
      }
    }
  });
}

export function readSuggesters(roomDoc: Y.Doc): Map<string, Suggester> {
  const suggesters = new Map<string, Suggester>();
  for (const [userId, value] of roomDoc.getMap<unknown>(ROOM_MAPS.suggesters)) {
    const parsed = suggesterSchema.safeParse(value);
    if (parsed.success && idSchema.safeParse(userId).success) {
      suggesters.set(userId, parsed.data);
    }
  }
  return suggesters;
}

export function writeSuggester(roomDoc: Y.Doc, userId: string, suggester: Suggester | null): void {
  const map = roomDoc.getMap<unknown>(ROOM_MAPS.suggesters);
  if (suggester === null) {
    if (map.has(userId)) {
      map.delete(userId);
    }
    return;
  }
  map.set(userId, suggesterSchema.parse(suggester));
}

export function canReviewSuggestions(actor: Pick<SuggestionActor, 'role' | 'suggesting'>): boolean {
  return actor.role === 'host' || (actor.role === 'editor' && !actor.suggesting);
}

export function applySuggestionSet(
  current: ReadonlyMap<string, Suggestion>,
  operation: Extract<SuggestionOperation, { kind: 'set' }>,
  actor: SuggestionActor,
  closed: ReadonlySet<string>,
  now: number,
): { readonly suggestions: Map<string, Suggestion>; readonly outcome: SuggestionOutcome } {
  const fail = (error: SuggestionError) => ({
    suggestions: new Map(current),
    outcome: { ok: false, error } as const,
  });
  if (!actor.suggesting) {
    return fail('forbidden');
  }
  for (const draft of operation.suggestions) {
    const existing = current.get(draft.id);
    if (existing !== undefined && existing.authorId !== actor.userId) {
      return fail('forbidden');
    }
  }
  const next = new Map(
    [...current].filter(
      ([, suggestion]) =>
        suggestion.authorId !== actor.userId || suggestion.fileId !== operation.fileId,
    ),
  );
  const ids: string[] = [];
  for (const draft of operation.suggestions) {
    if (closed.has(draft.id)) {
      continue;
    }
    if (next.size >= MAX_SUGGESTIONS) {
      return fail('too_many');
    }
    const existing = current.get(draft.id);
    const unchanged =
      existing?.insert === draft.insert &&
      existing.original === draft.original &&
      JSON.stringify([existing.start, existing.end]) === JSON.stringify([draft.start, draft.end]);
    next.set(draft.id, {
      authorId: actor.userId,
      name: actor.name,
      fileId: operation.fileId,
      start: draft.start,
      end: draft.end,
      insert: draft.insert,
      original: draft.original,
      createdAt: existing?.createdAt ?? now,
      updatedAt: unchanged ? existing.updatedAt : now,
    });
    ids.push(draft.id);
  }
  return { suggestions: next, outcome: { ok: true, ids } };
}

export function canRejectSuggestion(actor: SuggestionActor, suggestion: Suggestion): boolean {
  return canReviewSuggestions(actor) || suggestion.authorId === actor.userId;
}
