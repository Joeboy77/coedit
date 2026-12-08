import * as Y from 'yjs';
import type { HistoryRecord } from './historyLog.js';

export const HISTORY_TEXT_NAME = 'content';
const MINUTE_MS = 60_000;

type UpdateRecord = Extract<HistoryRecord, { kind: 'base' | 'edit' }>;

export interface HistoryStep {
  readonly ts: number;
  readonly userId: string | null;
}

export interface HistoryFile {
  readonly docId: string;
  readonly path: string;
  readonly steps: readonly HistoryStep[];
}

export interface AuthorRun {
  readonly text: string;
  readonly userId: string | null;
}

export interface HistoryFrame {
  readonly text: string;
  readonly runs: readonly AuthorRun[];
}

export interface Contribution {
  readonly userId: string;
  readonly name: string;
  readonly charactersAdded: number;
  readonly charactersRemoved: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly files: readonly string[];
  readonly activeMinutes: number;
}

function countLines(text: string): number {
  let count = 0;
  for (const character of text) {
    if (character === '\n') {
      count += 1;
    }
  }
  return count;
}

function applySafely(doc: Y.Doc, update: Uint8Array): void {
  try {
    Y.applyUpdate(doc, update);
  } catch {
    return;
  }
}

export class HistoryReplay {
  private readonly updates = new Map<string, UpdateRecord[]>();
  private readonly paths = new Map<string, string>();
  private readonly names = new Map<string, string>();

  constructor(records: readonly HistoryRecord[]) {
    for (const record of records) {
      switch (record.kind) {
        case 'room':
          break;
        case 'person':
          this.names.set(record.userId, record.name);
          break;
        case 'file':
          this.paths.set(record.fileId, record.path);
          break;
        case 'base':
        case 'edit': {
          const list = this.updates.get(record.docId) ?? [];
          list.push(record);
          this.updates.set(record.docId, list);
          break;
        }
      }
    }
  }

  nameOf(userId: string): string {
    return this.names.get(userId) ?? 'Someone';
  }

  files(): HistoryFile[] {
    return [...this.updates]
      .map(([docId, records]) => ({
        docId,
        path: this.paths.get(docId) ?? docId,
        steps: records.map((record) => ({
          ts: record.ts,
          userId: record.kind === 'edit' ? record.userId : null,
        })),
      }))
      .sort((left, right) => left.path.localeCompare(right.path));
  }

  frame(docId: string, step: number): HistoryFrame {
    const records = (this.updates.get(docId) ?? []).slice(0, Math.max(0, step + 1));
    const doc = new Y.Doc({ gc: false });
    const owners = new OwnerRanges();
    for (const record of records) {
      owners.learn(record);
      applySafely(doc, record.update);
    }
    const text = doc.getText(HISTORY_TEXT_NAME);
    const runs: AuthorRun[] = [];
    let item = text._start;
    while (item !== null) {
      if (!item.deleted && item.content instanceof Y.ContentString) {
        const { str } = item.content;
        let offset = 0;
        while (offset < str.length) {
          const clock = item.id.clock + offset;
          const userId = owners.ownerOf(item.id.client, clock);
          const length = Math.max(
            1,
            Math.min(str.length - offset, owners.runLength(item.id.client, clock)),
          );
          const piece = str.slice(offset, offset + length);
          offset += length;
          const last = runs.at(-1);
          if (last?.userId === userId) {
            runs[runs.length - 1] = { text: last.text + piece, userId };
          } else {
            runs.push({ text: piece, userId });
          }
        }
      }
      item = item.right;
    }
    return { text: text.toJSON(), runs };
  }

  contributions(): Contribution[] {
    const totals = new Map<
      string,
      {
        added: number;
        removed: number;
        linesAdded: number;
        linesRemoved: number;
        files: Set<string>;
        minutes: Set<number>;
      }
    >();
    for (const [docId, records] of this.updates) {
      const doc = new Y.Doc({ gc: false });
      const text = doc.getText(HISTORY_TEXT_NAME);
      for (const record of records) {
        const before = text.toJSON();
        let inserted = '';
        let deleted = '';
        const observer = (event: Y.YTextEvent): void => {
          let position = 0;
          for (const change of event.delta) {
            if (change.retain !== undefined) {
              position += change.retain;
            } else if (typeof change.insert === 'string') {
              inserted += change.insert;
            } else if (change.delete !== undefined) {
              deleted += before.slice(position, position + change.delete);
              position += change.delete;
            }
          }
        };
        text.observe(observer);
        applySafely(doc, record.update);
        text.unobserve(observer);
        if (record.kind !== 'edit' || (inserted === '' && deleted === '')) {
          continue;
        }
        const total = totals.get(record.userId) ?? {
          added: 0,
          removed: 0,
          linesAdded: 0,
          linesRemoved: 0,
          files: new Set<string>(),
          minutes: new Set<number>(),
        };
        total.added += inserted.length;
        total.removed += deleted.length;
        total.linesAdded += countLines(inserted);
        total.linesRemoved += countLines(deleted);
        total.files.add(this.paths.get(docId) ?? docId);
        total.minutes.add(Math.floor(record.ts / MINUTE_MS));
        totals.set(record.userId, total);
      }
    }
    return [...totals]
      .map(([userId, total]) => ({
        userId,
        name: this.nameOf(userId),
        charactersAdded: total.added,
        charactersRemoved: total.removed,
        linesAdded: total.linesAdded,
        linesRemoved: total.linesRemoved,
        files: [...total.files].sort(),
        activeMinutes: total.minutes.size,
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }
}

interface OwnedRange {
  readonly start: number;
  readonly end: number;
  readonly owner: string | null;
}

class OwnerRanges {
  private readonly ranges = new Map<number, OwnedRange[]>();

  learn(record: UpdateRecord): void {
    let decoded: ReturnType<typeof Y.decodeUpdate>;
    try {
      decoded = Y.decodeUpdate(record.update);
    } catch {
      return;
    }
    const owner = record.kind === 'edit' ? record.userId : null;
    for (const struct of decoded.structs) {
      if (!(struct instanceof Y.Item)) {
        continue;
      }
      const start = struct.id.clock;
      const end = start + struct.length;
      const known = this.ranges.get(struct.id.client) ?? [];
      if (!known.some((range) => range.start <= start && end <= range.end)) {
        known.push({ start, end, owner });
        this.ranges.set(struct.id.client, known);
      }
    }
  }

  ownerOf(client: number, clock: number): string | null {
    return this.rangeAt(client, clock)?.owner ?? null;
  }

  runLength(client: number, clock: number): number {
    const known = this.ranges.get(client) ?? [];
    const current = this.rangeAt(client, clock);
    if (current !== undefined) {
      return current.end - clock;
    }
    const next = known
      .filter((range) => range.start > clock)
      .reduce((nearest, range) => Math.min(nearest, range.start), Number.POSITIVE_INFINITY);
    return next - clock;
  }

  private rangeAt(client: number, clock: number): OwnedRange | undefined {
    return (this.ranges.get(client) ?? []).find(
      (range) => range.start <= clock && clock < range.end,
    );
  }
}
