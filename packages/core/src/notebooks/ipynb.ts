import { z } from 'zod';
import {
  ERROR_MIME,
  NO_OUTPUTS,
  STDERR_MIME,
  STDOUT_MIME,
  limitOutputs,
  type CellData,
  type CellMetadata,
  type CellOutput,
  type CellOutputs,
  type NotebookContent,
  type OutputItem,
} from './notebookDoc.js';

const multilineSchema = z.union([z.string(), z.array(z.string())]);

const rawOutputSchema = z.looseObject({
  output_type: z.string(),
  name: z.string().optional(),
  text: multilineSchema.optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  execution_count: z.number().int().nullable().optional(),
  ename: z.string().optional(),
  evalue: z.string().optional(),
  traceback: z.array(z.string()).optional(),
});

const rawCellSchema = z.looseObject({
  cell_type: z.string(),
  source: multilineSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  outputs: z.array(z.unknown()).optional(),
  execution_count: z.number().int().nullable().optional(),
});

const rawNotebookSchema = z.looseObject({
  cells: z.array(z.unknown()),
  metadata: z.record(z.string(), z.unknown()).optional(),
  nbformat: z.number().int().optional(),
  nbformat_minor: z.number().int().optional(),
});

export interface ParsedCell extends CellData {
  readonly outputs: CellOutputs;
}

export interface ParsedNotebook {
  readonly info: CellMetadata;
  readonly cells: readonly ParsedCell[];
}

const errorSchema = z.looseObject({
  name: z.string().optional(),
  message: z.string().optional(),
  stack: z.string().optional(),
});

function joined(value: z.infer<typeof multilineSchema> | undefined): string {
  return value === undefined ? '' : typeof value === 'string' ? value : value.join('');
}

function lines(text: string): string[] {
  return text.length === 0 ? [] : (text.match(/[^\n]*\n|[^\n]+$/g) ?? []);
}

function notebookLanguage(info: CellMetadata): string {
  const metadata = info['metadata'];
  if (typeof metadata !== 'object' || metadata === null) {
    return 'python';
  }
  const record = metadata as Record<string, unknown>;
  for (const key of ['language_info', 'kernelspec']) {
    const nested = record[key];
    if (typeof nested === 'object' && nested !== null) {
      const name = (nested as Record<string, unknown>)[
        key === 'language_info' ? 'name' : 'language'
      ];
      if (typeof name === 'string' && name.length > 0) {
        return name;
      }
    }
  }
  return 'python';
}

export function isTextMime(mime: string): boolean {
  return (
    mime.startsWith('text/') ||
    mime.endsWith('+json') ||
    mime.endsWith('+xml') ||
    mime === 'application/json' ||
    mime === 'application/javascript' ||
    mime === STDOUT_MIME ||
    mime === STDERR_MIME ||
    mime === ERROR_MIME
  );
}

function dataItem(mime: string, value: unknown): OutputItem | null {
  if (typeof value === 'string' || Array.isArray(value)) {
    const text = Array.isArray(value)
      ? value.filter((part) => typeof part === 'string').join('')
      : value;
    return isTextMime(mime) ? { mime, text } : { mime, data: text.replace(/\s+/g, '') };
  }
  if (typeof value === 'object' && value !== null) {
    return { mime, text: JSON.stringify(value) };
  }
  return null;
}

function outputFromRaw(raw: unknown): { output: CellOutput; count: number | null } | null {
  const parsed = rawOutputSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  const output = parsed.data;
  switch (output.output_type) {
    case 'stream':
      return {
        output: {
          items: [
            {
              mime: output.name === 'stderr' ? STDERR_MIME : STDOUT_MIME,
              text: joined(output.text),
            },
          ],
        },
        count: null,
      };
    case 'error':
      return {
        output: {
          items: [
            {
              mime: ERROR_MIME,
              text: JSON.stringify({
                name: output.ename ?? 'Error',
                message: output.evalue ?? '',
                stack: (output.traceback ?? []).join('\n'),
              }),
            },
          ],
        },
        count: null,
      };
    case 'execute_result':
    case 'display_data': {
      const items = Object.entries(output.data ?? {})
        .map(([mime, value]) => dataItem(mime, value))
        .filter((item): item is OutputItem => item !== null);
      return {
        output: {
          items,
          ...(output.metadata === undefined ? {} : { metadata: output.metadata }),
        },
        count: output.execution_count ?? null,
      };
    }
    default:
      return null;
  }
}

function cellFromRaw(raw: unknown, language: string): ParsedCell | null {
  const parsed = rawCellSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  const {
    cell_type: type,
    source,
    outputs: rawOutputs,
    execution_count: executionCount,
    ...rest
  } = parsed.data;
  const metadata: CellMetadata = { ...rest, metadata: rest.metadata ?? {} };
  const text = joined(source);
  if (type === 'markdown') {
    return { kind: 'markup', language: 'markdown', source: text, metadata, outputs: NO_OUTPUTS };
  }
  if (type === 'raw') {
    return { kind: 'code', language: 'raw', source: text, metadata, outputs: NO_OUTPUTS };
  }
  const outputs: CellOutput[] = [];
  for (const output of rawOutputs ?? []) {
    const converted = outputFromRaw(output);
    if (converted !== null) {
      outputs.push(converted.output);
    }
  }
  return {
    kind: 'code',
    language,
    source: text,
    metadata,
    outputs: limitOutputs({
      outputs,
      executionOrder: executionCount ?? null,
      success: null,
    }),
  };
}

export function parseIpynb(content: string): ParsedNotebook | null {
  let json: unknown;
  try {
    json = content.trim().length === 0 ? { cells: [] } : JSON.parse(content);
  } catch {
    return null;
  }
  const parsed = rawNotebookSchema.safeParse(json);
  if (!parsed.success) {
    return null;
  }
  const { cells: rawCells, ...info } = parsed.data;
  const language = notebookLanguage(info);
  const cells = rawCells
    .map((cell) => cellFromRaw(cell, language))
    .filter((cell): cell is ParsedCell => cell !== null);
  return { info, cells };
}

function rawData(item: OutputItem): unknown {
  if (item.data !== undefined) {
    return item.data;
  }
  const text = item.text ?? '';
  if (item.mime === 'application/json' || item.mime.endsWith('+json')) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  return lines(text);
}

function parseError(text: string | undefined): z.infer<typeof errorSchema> {
  try {
    const result = errorSchema.safeParse(JSON.parse(text ?? '{}'));
    return result.success ? result.data : {};
  } catch {
    return { message: text ?? '' };
  }
}

function rawOutputs(outputs: CellOutputs): unknown[] {
  const raw: unknown[] = [];
  for (const output of outputs.outputs) {
    const stream = output.items.find(
      (item) => item.mime === STDOUT_MIME || item.mime === STDERR_MIME,
    );
    if (stream !== undefined) {
      raw.push({
        output_type: 'stream',
        name: stream.mime === STDERR_MIME ? 'stderr' : 'stdout',
        text: lines(stream.text ?? ''),
      });
      continue;
    }
    const error = output.items.find((item) => item.mime === ERROR_MIME);
    if (error !== undefined) {
      const parsed = parseError(error.text);
      raw.push({
        output_type: 'error',
        ename: parsed.name ?? 'Error',
        evalue: parsed.message ?? '',
        traceback: (parsed.stack ?? '').split('\n'),
      });
      continue;
    }
    const data = Object.fromEntries(output.items.map((item) => [item.mime, rawData(item)]));
    raw.push(
      outputs.executionOrder === null
        ? { output_type: 'display_data', data, metadata: output.metadata ?? {} }
        : {
            output_type: 'execute_result',
            data,
            metadata: output.metadata ?? {},
            execution_count: outputs.executionOrder,
          },
    );
  }
  return raw;
}

function rawCell(cell: NotebookContent['cells'][number]): Record<string, unknown> {
  const { metadata } = cell;
  const base = { ...metadata, metadata: metadata['metadata'] ?? {}, source: lines(cell.source) };
  if (cell.kind === 'markup') {
    return { cell_type: 'markdown', ...base };
  }
  if (cell.language === 'raw') {
    return { cell_type: 'raw', ...base };
  }
  return {
    cell_type: 'code',
    execution_count: cell.outputs.executionOrder,
    ...base,
    outputs: rawOutputs(cell.outputs),
  };
}

export function serializeIpynb(content: NotebookContent): string {
  const notebook = {
    ...content.info,
    cells: content.cells.map(rawCell),
    metadata: content.info['metadata'] ?? {},
    nbformat: content.info['nbformat'] ?? 4,
    nbformat_minor: content.info['nbformat_minor'] ?? 5,
  };
  return `${JSON.stringify(notebook, null, 1)}\n`;
}
