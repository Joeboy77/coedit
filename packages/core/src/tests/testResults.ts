import { idSchema } from '@coedit/protocol';
import type * as Y from 'yjs';
import { z } from 'zod';
import { Emitter } from '../emitter.js';
import { ROOM_MAPS } from '../roomDocument.js';
import { parseXml, type XmlElement } from './xml.js';

export const TEST_STATUSES = ['passed', 'failed', 'skipped'] as const;
export type TestStatus = (typeof TEST_STATUSES)[number];

export const MAX_FAILURES = 200;
export const MAX_FAILURE_MESSAGE = 2_000;
export const MAX_TEST_NAME = 300;
export const MAX_REPORT_BYTES = 10 * 1024 * 1024;

export interface TestCase {
  readonly name: string;
  readonly suite: string;
  readonly status: TestStatus;
  readonly message: string;
  readonly details: string;
  readonly file: string | null;
  readonly line: number | null;
}

const failureSchema = z.strictObject({
  name: z.string().max(MAX_TEST_NAME),
  suite: z.string().max(MAX_TEST_NAME),
  message: z.string().max(MAX_FAILURE_MESSAGE),
  fileId: idSchema.nullable(),
  line: z.number().int().nonnegative().nullable(),
});

export const testResultsSchema = z.strictObject({
  at: z.number().int().nonnegative(),
  reports: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failures: z.array(failureSchema).max(MAX_FAILURES),
});

export type TestFailure = z.infer<typeof failureSchema>;
export type TestResults = z.infer<typeof testResultsSchema>;

export function readTestResults(roomDoc: Y.Doc): TestResults | null {
  const result = testResultsSchema.safeParse(
    roomDoc.getMap<unknown>(ROOM_MAPS.tests).get('results'),
  );
  return result.success ? result.data : null;
}

export function writeTestResults(roomDoc: Y.Doc, results: TestResults | null): void {
  const map = roomDoc.getMap<unknown>(ROOM_MAPS.tests);
  if (results === null) {
    if (map.has('results')) {
      map.delete('results');
    }
    return;
  }
  const parsed = testResultsSchema.parse(results);
  if (JSON.stringify(map.get('results')) !== JSON.stringify(parsed)) {
    map.set('results', parsed);
  }
}

function numberAttribute(element: XmlElement, name: string): number | null {
  const value = element.attributes.get(name);
  if (value === undefined || !/^\d+$/.test(value.trim())) {
    return null;
  }
  return Number.parseInt(value.trim(), 10);
}

function caseOf(element: XmlElement, suite: string, suiteFile: string | null): TestCase {
  const problem = element.children.find(
    (child) => child.name === 'failure' || child.name === 'error',
  );
  const skipped = element.children.some((child) => child.name === 'skipped');
  const classname = element.attributes.get('classname') ?? '';
  return {
    name: element.attributes.get('name') ?? '(unnamed test)',
    suite: classname || suite,
    status: problem !== undefined ? 'failed' : skipped ? 'skipped' : 'passed',
    message: problem?.attributes.get('message') ?? '',
    details: problem?.text.trim() ?? '',
    file: element.attributes.get('file') ?? element.attributes.get('filepath') ?? suiteFile,
    line: numberAttribute(element, 'line') ?? numberAttribute(element, 'lineno'),
  };
}

function collect(element: XmlElement, suite: string, file: string | null, into: TestCase[]): void {
  for (const child of element.children) {
    if (child.name === 'testsuite' || child.name === 'testsuites') {
      collect(
        child,
        child.attributes.get('name') ?? suite,
        child.attributes.get('file') ?? child.attributes.get('filepath') ?? file,
        into,
      );
    } else if (child.name === 'testcase') {
      into.push(caseOf(child, suite, file));
    }
  }
}

export function parseJunit(source: string): TestCase[] | null {
  const root = parseXml(source);
  if (root === null || (root.name !== 'testsuites' && root.name !== 'testsuite')) {
    return null;
  }
  const cases: TestCase[] = [];
  collect({ name: '', attributes: new Map(), children: [root], text: '' }, '', null, cases);
  return cases;
}

export interface FailureLocation {
  readonly path: string;
  readonly line: number | null;
}

const LOCATION =
  /(?:file:\/\/)?((?:[A-Za-z]:)?[^\s"'()<>,:]*[A-Za-z0-9_-]\.[A-Za-z0-9]+)(?:"?,? line |:)(\d+)/g;

export function locationsIn(text: string): FailureLocation[] {
  const found: FailureLocation[] = [];
  for (const match of text.matchAll(LOCATION)) {
    const path = match[1];
    const line = match[2];
    if (path !== undefined && line !== undefined) {
      found.push({ path, line: Number.parseInt(line, 10) });
    }
  }
  return found;
}

export interface Resolved {
  readonly fileId: string;
  readonly line: number | null;
}

export function locateFailure(
  test: TestCase,
  resolve: (path: string) => string | null,
): Resolved | null {
  const candidates = [...locationsIn(`${test.details}\n${test.message}`)];
  if (test.file !== null) {
    candidates.push({ path: test.file, line: test.line });
  }
  for (const candidate of candidates) {
    const fileId = resolve(candidate.path);
    if (fileId !== null) {
      return { fileId, line: candidate.line === null ? null : Math.max(0, candidate.line - 1) };
    }
  }
  return null;
}

export interface SummaryOptions {
  readonly at: number;
  readonly reports: number;
  readonly resolve: (path: string) => string | null;
  readonly clean: (text: string) => string;
}

export function summarise(cases: readonly TestCase[], options: SummaryOptions): TestResults {
  const failures: TestFailure[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const test of cases) {
    if (test.status === 'passed') {
      passed += 1;
      continue;
    }
    if (test.status === 'skipped') {
      skipped += 1;
      continue;
    }
    failed += 1;
    if (failures.length >= MAX_FAILURES) {
      continue;
    }
    const located = locateFailure(test, options.resolve);
    const message = options.clean(
      [test.message, test.details].filter((part) => part.length > 0).join('\n'),
    );
    failures.push({
      name: options.clean(test.name).slice(0, MAX_TEST_NAME),
      suite: options.clean(test.suite).slice(0, MAX_TEST_NAME),
      message: message.slice(0, MAX_FAILURE_MESSAGE),
      fileId: located?.fileId ?? null,
      line: located?.line ?? null,
    });
  }
  return {
    at: options.at,
    reports: options.reports,
    passed,
    failed,
    skipped,
    failures,
  };
}

export function failureTitle(failure: TestFailure): string {
  const firstLine = failure.message.split('\n').find((line) => line.trim().length > 0) ?? '';
  const name = failure.suite.length > 0 ? `${failure.suite} › ${failure.name}` : failure.name;
  return firstLine.length > 0 ? `${name}: ${firstLine.trim()}` : name;
}

export function resultsText(results: TestResults): string {
  const parts = [`${String(results.passed)} passed`, `${String(results.failed)} failed`];
  if (results.skipped > 0) {
    parts.push(`${String(results.skipped)} skipped`);
  }
  return parts.join(', ');
}

export class HostTestResults {
  private current: TestResults | null = null;
  private readonly stop: () => void;

  constructor(private readonly roomDoc: Y.Doc) {
    writeTestResults(roomDoc, null);
    const map = roomDoc.getMap<unknown>(ROOM_MAPS.tests);
    const observer = (_event: Y.YMapEvent<unknown>, transaction: Y.Transaction): void => {
      if (!transaction.local) {
        writeTestResults(roomDoc, this.current);
      }
    };
    map.observe(observer);
    this.stop = () => {
      map.unobserve(observer);
    };
  }

  results(): TestResults | null {
    return this.current;
  }

  publish(results: TestResults | null): void {
    this.current = results;
    writeTestResults(this.roomDoc, results);
  }

  dispose(): void {
    this.stop();
  }
}

export class RoomTestResults {
  readonly onDidChange = new Emitter<TestResults | null>();
  private readonly stop: () => void;

  constructor(private readonly roomDoc: Y.Doc) {
    const map = roomDoc.getMap<unknown>(ROOM_MAPS.tests);
    const observer = (): void => {
      this.onDidChange.emit(readTestResults(roomDoc));
    };
    map.observe(observer);
    this.stop = () => {
      map.unobserve(observer);
    };
  }

  results(): TestResults | null {
    return readTestResults(this.roomDoc);
  }

  dispose(): void {
    this.stop();
    this.onDidChange.clear();
  }
}
