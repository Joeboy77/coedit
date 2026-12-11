import { idSchema } from '@coedit/protocol';
import * as Y from 'yjs';
import { z } from 'zod';

export const NOTEBOOK_KEYS = {
  order: 'order',
  cells: 'cells',
  info: 'info',
  outputs: 'outputs',
} as const;

export const CELL_KINDS = ['code', 'markup'] as const;
export type CellKind = (typeof CELL_KINDS)[number];

export const MAX_CELLS = 5_000;
export const MAX_CELL_OUTPUT_CHARS = 400_000;
export const MAX_NOTEBOOK_OUTPUT_CHARS = 3_000_000;
export const MAX_NOTEBOOK_BYTES = 20 * 1024 * 1024;
export const MAX_METADATA_CHARS = 100_000;
export const OUTPUT_TOO_LARGE = 'This output is too large to share in CoEdit.';
export const TEXT_MIME = 'text/plain';
export const STDOUT_MIME = 'application/vnd.code.notebook.stdout';
export const STDERR_MIME = 'application/vnd.code.notebook.stderr';
export const ERROR_MIME = 'application/vnd.code.notebook.error';

const metadataSchema = z.record(z.string(), z.unknown());

export type CellMetadata = z.infer<typeof metadataSchema>;

export interface CellData {
  readonly kind: CellKind;
  readonly language: string;
  readonly source: string;
  readonly metadata: CellMetadata;
}

const outputItemSchema = z.strictObject({
  mime: z.string().min(1).max(200),
  text: z.string().optional(),
  data: z.string().optional(),
});

const cellOutputSchema = z.strictObject({
  items: z.array(outputItemSchema).max(50),
  metadata: metadataSchema.optional(),
});

export const cellOutputsSchema = z.strictObject({
  outputs: z.array(cellOutputSchema).max(200),
  executionOrder: z.number().int().nonnegative().nullable(),
  success: z.boolean().nullable(),
});

export type OutputItem = z.infer<typeof outputItemSchema>;
export type CellOutput = z.infer<typeof cellOutputSchema>;
export type CellOutputs = z.infer<typeof cellOutputsSchema>;

export const NO_OUTPUTS: CellOutputs = { outputs: [], executionOrder: null, success: null };

export interface NotebookCell extends CellData {
  readonly id: string;
  readonly outputs: CellOutputs;
}

export interface NotebookContent {
  readonly info: CellMetadata;
  readonly cells: readonly NotebookCell[];
}

function orderOf(doc: Y.Doc): Y.Array<string> {
  return doc.getArray<string>(NOTEBOOK_KEYS.order);
}

function cellsOf(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap<Y.Map<unknown>>(NOTEBOOK_KEYS.cells);
}

function outputsOf(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap<unknown>(NOTEBOOK_KEYS.outputs);
}

function parseJson(value: unknown): CellMetadata {
  if (typeof value !== 'string') {
    return {};
  }
  try {
    const result = metadataSchema.safeParse(JSON.parse(value));
    return result.success ? result.data : {};
  } catch {
    return {};
  }
}

function metadataText(metadata: CellMetadata): string {
  const text = JSON.stringify(metadata);
  return text.length > MAX_METADATA_CHARS ? '{}' : text;
}

function cellMap(cell: CellData): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  map.set('kind', cell.kind);
  map.set('language', cell.language.slice(0, 100));
  map.set('source', new Y.Text(cell.source));
  map.set('metadata', metadataText(cell.metadata));
  return map;
}

function isCell(value: unknown): value is Y.Map<unknown> {
  return value instanceof Y.Map && value.get('source') instanceof Y.Text;
}

export function isNotebookDoc(doc: Y.Doc): boolean {
  return doc.share.has(NOTEBOOK_KEYS.order);
}

export function cellIds(doc: Y.Doc): string[] {
  const seen = new Set<string>();
  const cells = cellsOf(doc);
  const ids: string[] = [];
  for (const id of orderOf(doc).toArray()) {
    if (!seen.has(id) && idSchema.safeParse(id).success && isCell(cells.get(id))) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export function normaliseOrder(doc: Y.Doc): void {
  const order = orderOf(doc);
  const cells = cellsOf(doc);
  const seen = new Set<string>();
  const stale: number[] = [];
  order.toArray().forEach((id, index) => {
    if (seen.has(id) || !idSchema.safeParse(id).success || !isCell(cells.get(id))) {
      stale.push(index);
    } else {
      seen.add(id);
    }
  });
  if (stale.length === 0) {
    return;
  }
  doc.transact(() => {
    for (const index of stale.reverse()) {
      order.delete(index, 1);
    }
  });
}

export function readCell(doc: Y.Doc, id: string): CellData | null {
  const map = cellsOf(doc).get(id);
  if (!isCell(map)) {
    return null;
  }
  const kind = map.get('kind');
  const language = map.get('language');
  return {
    kind: kind === 'markup' ? 'markup' : 'code',
    language: typeof language === 'string' && language.length > 0 ? language : 'plaintext',
    source: (map.get('source') as Y.Text).toJSON(),
    metadata: parseJson(map.get('metadata')),
  };
}

export function cellSource(doc: Y.Doc, id: string): Y.Text | null {
  const map = cellsOf(doc).get(id);
  return isCell(map) ? (map.get('source') as Y.Text) : null;
}

export function cellIdOfText(doc: Y.Doc, text: Y.Text): string | null {
  for (const [id, map] of cellsOf(doc)) {
    if (isCell(map) && map.get('source') === text) {
      return id;
    }
  }
  return null;
}

export function setCellLanguage(doc: Y.Doc, id: string, language: string): void {
  const map = cellsOf(doc).get(id);
  if (isCell(map) && map.get('language') !== language) {
    map.set('language', language.slice(0, 100));
  }
}

export function setCellMetadata(doc: Y.Doc, id: string, metadata: CellMetadata): void {
  const map = cellsOf(doc).get(id);
  const text = metadataText(metadata);
  if (isCell(map) && map.get('metadata') !== text) {
    map.set('metadata', text);
  }
}

function anchorIndex(order: readonly string[], after: string | null): number {
  if (after === null) {
    return 0;
  }
  const index = order.indexOf(after);
  return index === -1 ? order.length : index + 1;
}

export function insertCells(
  doc: Y.Doc,
  after: string | null,
  cells: readonly CellData[],
  newId: () => string,
): string[] {
  normaliseOrder(doc);
  const room = Math.max(0, MAX_CELLS - cellIds(doc).length);
  const added = cells.slice(0, room).map((cell) => ({ id: newId(), cell }));
  if (added.length === 0) {
    return [];
  }
  doc.transact(() => {
    const map = cellsOf(doc);
    for (const { id, cell } of added) {
      map.set(id, cellMap(cell));
    }
    orderOf(doc).insert(
      anchorIndex(orderOf(doc).toArray(), after),
      added.map(({ id }) => id),
    );
  });
  return added.map(({ id }) => id);
}

export function placeCells(doc: Y.Doc, after: string | null, ids: readonly string[]): void {
  normaliseOrder(doc);
  const present = new Set(cellIds(doc));
  const moving = ids.filter((id) => present.has(id));
  if (moving.length === 0) {
    return;
  }
  doc.transact(() => {
    const order = orderOf(doc);
    for (const id of moving) {
      const index = order.toArray().indexOf(id);
      if (index !== -1) {
        order.delete(index, 1);
      }
    }
    const anchor = after !== null && moving.includes(after) ? null : after;
    order.insert(anchorIndex(order.toArray(), anchor), moving);
  });
}

export function deleteCells(doc: Y.Doc, ids: readonly string[]): void {
  normaliseOrder(doc);
  doc.transact(() => {
    const order = orderOf(doc);
    for (const id of ids) {
      const index = order.toArray().indexOf(id);
      if (index !== -1) {
        order.delete(index, 1);
      }
      cellsOf(doc).delete(id);
      outputsOf(doc).delete(id);
    }
  });
}

export function readInfo(doc: Y.Doc): CellMetadata {
  return parseJson(doc.getMap<unknown>(NOTEBOOK_KEYS.info).get('metadata'));
}

export function writeInfo(doc: Y.Doc, info: CellMetadata): void {
  const map = doc.getMap<unknown>(NOTEBOOK_KEYS.info);
  const text = metadataText(info);
  if (map.get('metadata') !== text) {
    map.set('metadata', text);
  }
}

function itemChars(item: OutputItem): number {
  return item.mime.length + (item.text?.length ?? 0) + (item.data?.length ?? 0);
}

export function outputChars(outputs: CellOutputs): number {
  return outputs.outputs.reduce(
    (total, output) => total + output.items.reduce((sum, item) => sum + itemChars(item), 0) + 16,
    0,
  );
}

export function limitOutputs(outputs: CellOutputs, maxChars = MAX_CELL_OUTPUT_CHARS): CellOutputs {
  const parsed = cellOutputsSchema.safeParse(outputs);
  if (!parsed.success) {
    return NO_OUTPUTS;
  }
  if (outputChars(parsed.data) <= maxChars) {
    return parsed.data;
  }
  return {
    ...parsed.data,
    outputs: [{ items: [{ mime: STDERR_MIME, text: OUTPUT_TOO_LARGE }] }],
  };
}

export function readOutputs(doc: Y.Doc, id: string): CellOutputs {
  const result = cellOutputsSchema.safeParse(outputsOf(doc).get(id));
  return result.success ? result.data : NO_OUTPUTS;
}

export function writeOutputs(doc: Y.Doc, id: string, outputs: CellOutputs): void {
  const map = outputsOf(doc);
  let limited = limitOutputs(outputs);
  const others = [...map.keys()]
    .filter((key) => key !== id)
    .reduce((total, key) => total + outputChars(readOutputs(doc, key)), 0);
  if (others + outputChars(limited) > MAX_NOTEBOOK_OUTPUT_CHARS) {
    limited = limitOutputs(limited, 0);
  }
  if (limited.outputs.length === 0 && limited.executionOrder === null && limited.success === null) {
    if (map.has(id)) {
      map.delete(id);
    }
    return;
  }
  if (JSON.stringify(map.get(id)) !== JSON.stringify(limited)) {
    map.set(id, limited);
  }
}

export function sameOutputs(left: CellOutputs, right: CellOutputs): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function outputsMap(doc: Y.Doc): Y.Map<unknown> {
  return outputsOf(doc);
}

export interface StructureChange {
  readonly origin: unknown;
  readonly local: boolean;
  readonly order: boolean;
  readonly info: boolean;
  readonly cells: ReadonlySet<string>;
  readonly outputs: ReadonlySet<string>;
  readonly texts: boolean;
}

export function observeNotebook(
  doc: Y.Doc,
  listener: (change: StructureChange) => void,
): () => void {
  const order = orderOf(doc);
  const cells = cellsOf(doc);
  const info = doc.getMap<unknown>(NOTEBOOK_KEYS.info);
  const outputs = outputsOf(doc);
  const handler = (transaction: Y.Transaction): void => {
    const changedCells = new Set<string>();
    const changedOutputs = new Set<string>();
    let texts = false;
    for (const [type, keys] of transaction.changed) {
      if ((type as unknown) === outputs) {
        for (const key of keys) {
          if (key !== null) {
            changedOutputs.add(key);
          }
        }
      } else if (type instanceof Y.Text) {
        texts = true;
      } else if (type instanceof Y.Map && type.parent === cells) {
        const key = type._item?.parentSub;
        if (typeof key === 'string') {
          changedCells.add(key);
        }
      }
    }
    const touched = (target: unknown): boolean =>
      [...transaction.changed.keys()].some((type) => (type as unknown) === target);
    const change: StructureChange = {
      origin: transaction.origin,
      local: transaction.local,
      order: touched(order) || touched(cells),
      info: touched(info),
      cells: changedCells,
      outputs: changedOutputs,
      texts,
    };
    if (change.order || change.info || texts || changedCells.size > 0 || changedOutputs.size > 0) {
      listener(change);
    }
  };
  doc.on('afterTransaction', handler);
  return () => {
    doc.off('afterTransaction', handler);
  };
}

export function writeNotebook(doc: Y.Doc, content: NotebookContent, newId: () => string): void {
  doc.transact(() => {
    const order = orderOf(doc);
    order.delete(0, order.length);
    const cells = cellsOf(doc);
    for (const key of [...cells.keys()]) {
      cells.delete(key);
    }
    const outputs = outputsOf(doc);
    for (const key of [...outputs.keys()]) {
      outputs.delete(key);
    }
    writeInfo(doc, content.info);
    const ids = insertCells(doc, null, content.cells, newId);
    content.cells.slice(0, ids.length).forEach((cell, index) => {
      const id = ids[index];
      if (id !== undefined) {
        writeOutputs(doc, id, cell.outputs);
      }
    });
  });
}

export function readNotebook(doc: Y.Doc): NotebookContent {
  const cells: NotebookCell[] = [];
  for (const id of cellIds(doc)) {
    const cell = readCell(doc, id);
    if (cell !== null) {
      cells.push({ ...cell, id, outputs: readOutputs(doc, id) });
    }
  }
  return { info: readInfo(doc), cells };
}
