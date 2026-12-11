import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  cellIdOfText,
  cellIds,
  cellSource,
  deleteCells,
  ERROR_MIME,
  insertCells,
  isNotebookDoc,
  limitOutputs,
  MAX_CELL_OUTPUT_CHARS,
  MAX_CELLS,
  MAX_NOTEBOOK_OUTPUT_CHARS,
  NO_OUTPUTS,
  NOTEBOOK_KEYS,
  normaliseOrder,
  observeNotebook,
  OUTPUT_TOO_LARGE,
  outputsMap,
  parseIpynb,
  placeCells,
  readCell,
  readInfo,
  readNotebook,
  readOutputs,
  sameOutputs,
  serializeIpynb,
  setCellLanguage,
  setCellMetadata,
  STDERR_MIME,
  STDOUT_MIME,
  writeInfo,
  writeNotebook,
  writeOutputs,
  type CellData,
  type StructureChange,
} from '../src/index.js';

function ids(): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `cell${String(next)}`;
  };
}

function code(source: string): CellData {
  return { kind: 'code', language: 'python', source, metadata: {} };
}

function sync(from: Y.Doc, to: Y.Doc): void {
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
}

function sources(doc: Y.Doc): string[] {
  return cellIds(doc).map((id) => readCell(doc, id)?.source ?? '');
}

const SAMPLE = JSON.stringify({
  cells: [
    { cell_type: 'markdown', metadata: {}, source: ['# Title\n', 'Body'] },
    {
      cell_type: 'code',
      execution_count: 3,
      id: 'abc',
      metadata: { tags: ['x'] },
      source: 'print(1)\nx',
      outputs: [
        { output_type: 'stream', name: 'stdout', text: ['1\n'] },
        { output_type: 'stream', name: 'stderr', text: 'warn' },
        {
          output_type: 'execute_result',
          execution_count: 3,
          data: {
            'text/plain': ['2'],
            'image/png': 'iVBO\nRw==',
            'application/json': { a: 1 },
          },
          metadata: {},
        },
        {
          output_type: 'error',
          ename: 'ValueError',
          evalue: 'bad',
          traceback: ['line one', 'line two'],
        },
        { output_type: 'unknown' },
        'nonsense',
      ],
    },
    { cell_type: 'raw', metadata: {}, source: 'raw text' },
    { cell_type: 'code', source: [] },
    'not a cell',
  ],
  metadata: { language_info: { name: 'python' } },
  nbformat: 4,
  nbformat_minor: 5,
});

describe('notebook documents', () => {
  it('writes a notebook, reads it back and round-trips through ipynb', () => {
    const parsed = parseIpynb(SAMPLE);
    expect(parsed).not.toBeNull();
    if (parsed === null) {
      return;
    }
    expect(parsed.cells.map((cell) => [cell.kind, cell.language])).toEqual([
      ['markup', 'markdown'],
      ['code', 'python'],
      ['code', 'raw'],
      ['code', 'python'],
    ]);
    const printed = parsed.cells[1];
    expect(printed?.source).toBe('print(1)\nx');
    expect(printed?.metadata).toEqual({ id: 'abc', metadata: { tags: ['x'] } });
    expect(printed?.outputs.executionOrder).toBe(3);
    expect(printed?.outputs.outputs.map((output) => output.items.map((item) => item.mime))).toEqual(
      [[STDOUT_MIME], [STDERR_MIME], ['text/plain', 'image/png', 'application/json'], [ERROR_MIME]],
    );
    expect(printed?.outputs.outputs[2]?.items[1]).toEqual({ mime: 'image/png', data: 'iVBORw==' });

    const doc = new Y.Doc();
    expect(isNotebookDoc(doc)).toBe(false);
    writeNotebook(
      doc,
      { info: parsed.info, cells: parsed.cells.map((cell) => ({ ...cell, id: '' })) },
      ids(),
    );
    expect(isNotebookDoc(doc)).toBe(true);
    expect(sources(doc)).toEqual(['# Title\nBody', 'print(1)\nx', 'raw text', '']);
    const content = readNotebook(doc);
    expect(readInfo(doc)).toEqual(parsed.info);
    const again = parseIpynb(serializeIpynb(content));
    expect(again?.cells.map((cell) => cell.source)).toEqual(sources(doc));
    expect(again?.cells[1]?.outputs).toEqual(printed?.outputs);
    expect(again?.cells[1]?.metadata).toEqual(printed?.metadata);
    const json = JSON.parse(serializeIpynb(content)) as { nbformat: number; cells: unknown[] };
    expect(json.nbformat).toBe(4);
    expect(json.cells).toHaveLength(4);
  });

  it('reads empty, odd and broken files', () => {
    expect(parseIpynb('')).toEqual({ info: {}, cells: [] });
    expect(parseIpynb('{')).toBeNull();
    expect(parseIpynb('[]')).toBeNull();
    const plain = parseIpynb(
      JSON.stringify({
        cells: [{ cell_type: 'code', source: 'x', outputs: [] }],
        metadata: { kernelspec: { language: 'julia' } },
      }),
    );
    expect(plain?.cells[0]?.language).toBe('julia');
    expect(
      parseIpynb(JSON.stringify({ cells: [{ cell_type: 'code' }], metadata: { other: 1 } }))
        ?.cells[0]?.language,
    ).toBe('python');
    expect(
      parseIpynb(
        JSON.stringify({
          cells: [{ cell_type: 'code' }],
          metadata: { kernelspec: 'x', language_info: {} },
        }),
      )?.cells[0]?.language,
    ).toBe('python');
    const serialized = JSON.parse(
      serializeIpynb({
        info: {},
        cells: [
          {
            id: 'a',
            kind: 'code',
            language: 'python',
            source: '',
            metadata: {},
            outputs: {
              outputs: [
                { items: [{ mime: ERROR_MIME, text: 'not json' }] },
                { items: [{ mime: ERROR_MIME, text: '[]' }] },
                { items: [{ mime: 'application/json', text: 'not json' }] },
              ],
              executionOrder: null,
              success: false,
            },
          },
        ],
      }),
    ) as {
      cells: { outputs: { output_type: string; evalue?: string }[] }[];
      nbformat_minor: number;
    };
    expect(serialized.nbformat_minor).toBe(5);
    expect(serialized.cells[0]?.outputs.map((output) => output.output_type)).toEqual([
      'error',
      'error',
      'display_data',
    ]);
    expect(serialized.cells[0]?.outputs[0]?.evalue).toBe('not json');
  });

  it('inserts, moves and deletes cells, and merges concurrent edits', () => {
    const first = new Y.Doc();
    const newId = ids();
    writeNotebook(first, { info: { nbformat: 4 }, cells: [] }, newId);
    const [a, b, c] = insertCells(first, null, [code('a'), code('b'), code('c')], newId);
    expect(sources(first)).toEqual(['a', 'b', 'c']);
    const second = new Y.Doc();
    sync(first, second);
    insertCells(first, a ?? null, [code('after a')], newId);
    cellSource(second, c ?? '')?.insert(1, '!');
    placeCells(second, null, [c ?? '']);
    sync(first, second);
    sync(second, first);
    expect(sources(first)).toEqual(['c!', 'a', 'after a', 'b']);
    expect(sources(second)).toEqual(sources(first));
    placeCells(first, b ?? null, [b ?? '']);
    placeCells(first, null, ['missing']);
    expect(sources(first)).toEqual(['b', 'c!', 'a', 'after a']);
    deleteCells(first, [a ?? '', 'missing']);
    expect(sources(first)).toEqual(['b', 'c!', 'after a']);
    expect(insertCells(first, 'gone', [code('end')], newId)).toHaveLength(1);
    expect(sources(first).at(-1)).toBe('end');
    const text = cellSource(first, b ?? '');
    expect(text === null ? null : cellIdOfText(first, text)).toBe(b);
    expect(cellIdOfText(first, new Y.Text())).toBeNull();
    expect(cellSource(first, 'missing')).toBeNull();
    expect(readCell(first, 'missing')).toBeNull();
  });

  it('drops duplicate and dangling ids when two people move the same cell', () => {
    const first = new Y.Doc();
    const newId = ids();
    const [a, b] = insertCells(first, null, [code('a'), code('b')], newId);
    const second = new Y.Doc();
    sync(first, second);
    placeCells(first, null, [b ?? '']);
    placeCells(second, a ?? null, [b ?? '']);
    first.getArray<string>(NOTEBOOK_KEYS.order).push(['ghost', '!!']);
    sync(first, second);
    sync(second, first);
    expect(cellIds(first)).toEqual(cellIds(second));
    expect(new Set(cellIds(first))).toEqual(new Set([a, b]));
    normaliseOrder(first);
    expect(first.getArray<string>(NOTEBOOK_KEYS.order).toArray()).toEqual(cellIds(first));
    normaliseOrder(first);
  });

  it('keeps cell settings and limits outputs', () => {
    const doc = new Y.Doc();
    const [id = ''] = insertCells(doc, null, [code('x')], ids());
    setCellLanguage(doc, id, 'javascript');
    setCellLanguage(doc, id, 'javascript');
    setCellMetadata(doc, id, { tags: ['a'] });
    setCellMetadata(doc, id, { huge: 'x'.repeat(200_000) });
    setCellLanguage(doc, 'missing', 'x');
    expect(readCell(doc, id)).toMatchObject({ language: 'javascript', metadata: {} });
    const cell = doc.getMap<Y.Map<unknown>>(NOTEBOOK_KEYS.cells).get(id);
    cell?.set('metadata', '{broken');
    cell?.set('language', '');
    expect(readCell(doc, id)).toMatchObject({ language: 'plaintext', metadata: {} });
    cell?.set('metadata', 7);
    expect(readCell(doc, id)?.metadata).toEqual({});
    writeInfo(doc, { a: 1 });
    writeInfo(doc, { a: 1 });
    expect(readInfo(doc)).toEqual({ a: 1 });

    const small = {
      outputs: [{ items: [{ mime: STDOUT_MIME, text: 'hi' }] }],
      executionOrder: 1,
      success: true,
    };
    writeOutputs(doc, id, small);
    writeOutputs(doc, id, small);
    expect(readOutputs(doc, id)).toEqual(small);
    expect(sameOutputs(readOutputs(doc, id), small)).toBe(true);
    const big = {
      ...small,
      outputs: [{ items: [{ mime: 'image/png', data: 'A'.repeat(MAX_CELL_OUTPUT_CHARS) }] }],
    };
    expect(limitOutputs(big).outputs[0]?.items[0]?.text).toBe(OUTPUT_TOO_LARGE);
    expect(limitOutputs({ outputs: 'bad' } as never)).toEqual(NO_OUTPUTS);
    writeOutputs(doc, id, NO_OUTPUTS);
    expect(outputsMap(doc).has(id)).toBe(false);
    writeOutputs(doc, id, NO_OUTPUTS);
    outputsMap(doc).set('junk', 'x');
    expect(readOutputs(doc, 'junk')).toEqual(NO_OUTPUTS);

    const many = new Y.Doc();
    const newId = ids();
    const cells = insertCells(
      many,
      null,
      Array.from({ length: 10 }, () => code('')),
      newId,
    );
    const chunk = Math.floor(MAX_NOTEBOOK_OUTPUT_CHARS / 8);
    for (const cellId of cells) {
      writeOutputs(many, cellId, {
        outputs: [
          {
            items: [
              {
                mime: 'text/plain',
                text: 'x'.repeat(Math.min(chunk, MAX_CELL_OUTPUT_CHARS - 100)),
              },
            ],
          },
        ],
        executionOrder: null,
        success: null,
      });
    }
    expect(readOutputs(many, cells.at(-1) ?? '').outputs[0]?.items[0]?.text).toBe(OUTPUT_TOO_LARGE);
  });

  it('stops at the cell limit and reports what changed', () => {
    const doc = new Y.Doc();
    const newId = ids();
    insertCells(
      doc,
      null,
      Array.from({ length: MAX_CELLS }, () => code('')),
      newId,
    );
    expect(insertCells(doc, null, [code('more')], newId)).toEqual([]);

    const watched = new Y.Doc();
    const [id = ''] = insertCells(watched, null, [code('a')], ids());
    const changes: StructureChange[] = [];
    const stop = observeNotebook(watched, (change) => changes.push(change));
    cellSource(watched, id)?.insert(0, 'x');
    setCellLanguage(watched, id, 'r');
    writeOutputs(watched, id, { outputs: [], executionOrder: 2, success: true });
    writeInfo(watched, { b: 2 });
    watched.getMap('other').set('a', 1);
    deleteCells(watched, [id]);
    stop();
    writeInfo(watched, { c: 3 });
    expect(
      changes.map((change) => [
        change.texts,
        change.cells.size,
        change.outputs.size,
        change.info,
        change.order,
      ]),
    ).toEqual([
      [true, 0, 0, false, false],
      [false, 1, 0, false, false],
      [false, 0, 1, false, false],
      [false, 0, 0, true, false],
      [false, 0, 1, false, true],
    ]);
  });
});
