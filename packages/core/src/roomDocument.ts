import type * as Y from 'yjs';
import { z } from 'zod';

export const ROOM_MAPS = {
  meta: 'meta',
  manifest: 'manifest',
  users: 'users',
  run: 'run',
  runners: 'runners',
  comments: 'comments',
  ports: 'ports',
  locks: 'locks',
  terminal: 'terminal',
  suggestions: 'suggestions',
  suggesters: 'suggesters',
  debug: 'debug',
  ai: 'ai',
  aiChat: 'aiChat',
  classroom: 'classroom',
  interview: 'interview',
  tests: 'tests',
} as const;

const scopeKindSchema = z.enum(['file', 'files', 'folder', 'workspace']);

const roomMetaSchema = z.object({
  protocolVersion: z.number().int().positive(),
  hostUserId: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  keepAlive: z.boolean(),
  scopeKind: scopeKindSchema,
  recording: z.boolean().optional(),
  suggestEveryone: z.boolean().optional(),
});

const manifestEntrySchema = z.object({
  path: z
    .string()
    .min(1)
    .max(4_096)
    .refine(
      (path) => !path.split('/').some((part) => part === '..' || part === '.' || part === ''),
      {
        error: 'path must be a normalised relative path',
      },
    ),
  kind: z.enum(['text', 'binary', 'dir', 'notebook']),
  size: z.number().int().nonnegative(),
  readOnly: z.boolean(),
  protected: z.boolean(),
});

export type RoomMeta = z.infer<typeof roomMetaSchema>;
export type ManifestEntry = z.infer<typeof manifestEntrySchema>;

export function writeRoomMeta(roomDoc: Y.Doc, meta: RoomMeta): void {
  const map = roomDoc.getMap<unknown>(ROOM_MAPS.meta);
  roomDoc.transact(() => {
    for (const [key, value] of Object.entries(roomMetaSchema.parse(meta))) {
      map.set(key, value);
    }
  });
}

export function readRoomMeta(roomDoc: Y.Doc): RoomMeta | null {
  const result = roomMetaSchema.safeParse(roomDoc.getMap<unknown>(ROOM_MAPS.meta).toJSON());
  return result.success ? result.data : null;
}

export function writeManifestEntry(roomDoc: Y.Doc, fileId: string, entry: ManifestEntry): void {
  roomDoc.getMap<unknown>(ROOM_MAPS.manifest).set(fileId, manifestEntrySchema.parse(entry));
}

export function readManifest(roomDoc: Y.Doc): Map<string, ManifestEntry> {
  const manifest = new Map<string, ManifestEntry>();
  for (const [fileId, value] of roomDoc.getMap<unknown>(ROOM_MAPS.manifest).entries()) {
    const result = manifestEntrySchema.safeParse(value);
    if (result.success) {
      manifest.set(fileId, result.data);
    }
  }
  return manifest;
}

export function setSuggestEveryone(roomDoc: Y.Doc, on: boolean): void {
  roomDoc.getMap<unknown>(ROOM_MAPS.meta).set('suggestEveryone', on);
}
