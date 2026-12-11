import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  decodeEntities,
  HostTestResults,
  locateFailure,
  locationsIn,
  MAX_FAILURES,
  MAX_XML_DEPTH,
  parseJunit,
  parseXml,
  readTestResults,
  resultsText,
  ROOM_MAPS,
  RoomTestResults,
  summarise,
  writeTestResults,
  type TestCase,
} from '../src/index.js';

const PYTEST = `<?xml version="1.0" encoding="utf-8"?>
<!-- generated -->
<testsuites name="pytest tests">
  <testsuite name="pytest" errors="0" failures="1" skipped="1" tests="4">
    <testcase classname="tests.test_math" name="test_add" file="tests/test_math.py" line="3" time="0.001" />
    <testcase classname="tests.test_math" name="test_sub &amp; more" file="tests/test_math.py" line="7">
      <failure message="assert 1 == 2">def test_sub():
&gt;       assert 1 == 2
E       assert 1 == 2

tests/test_math.py:9: AssertionError</failure>
    </testcase>
    <testcase classname="tests.test_math" name="test_skip"><skipped message="later"/></testcase>
    <testcase classname="tests.test_io" name="test_error"><error message="boom"><![CDATA[Traceback:
  File "/home/me/project/src/io.py", line 12, in read
OSError: <boom>]]></error></testcase>
  </testsuite>
</testsuites>`;

const JEST = `<testsuites><testsuite name="sum" file="src/sum.test.ts">
<testcase name="adds" classname="sum adds"/>
<testcase name="fails"><failure>Error: expected 3
    at Object.&lt;anonymous&gt; (C:\\work\\app\\src\\sum.test.ts:4:17)</failure></testcase>
</testsuite></testsuites>`;

function resolver(shared: Record<string, string>): (path: string) => string | null {
  return (path) => {
    const normal = path.replace(/\\/g, '/');
    for (const [suffix, fileId] of Object.entries(shared)) {
      if (normal === suffix || normal.endsWith(`/${suffix}`)) {
        return fileId;
      }
    }
    return null;
  };
}

function caseAt(cases: readonly TestCase[], index: number): TestCase {
  const found = cases[index];
  if (found === undefined) {
    throw new Error(`No test case ${String(index)}.`);
  }
  return found;
}

describe('xml', () => {
  it('reads elements, attributes, text, CDATA and entities', () => {
    const root = parseXml(
      `<a x='1' y="&lt;2&gt;" x="3"><ns:b>t&#65;&#x42;&bogus;&#0;</ns:b><c/>tail</a>`,
    );
    expect(root?.name).toBe('a');
    expect(root?.attributes.get('x')).toBe('1');
    expect(root?.attributes.get('y')).toBe('<2>');
    expect(root?.children.map((child) => child.name)).toEqual(['b', 'c']);
    expect(root?.children[0]?.text).toBe('tAB&bogus;&#0;');
    expect(root?.text).toBe('tail');
    expect(parseXml('<only/>')?.name).toBe('only');
    expect(decodeEntities('&quot;&apos;&amp;')).toBe(`"'&`);
  });

  it('rejects broken or hostile documents', () => {
    for (const broken of [
      '<a>',
      '<a></b>',
      '<!-- x',
      '<a><![CDATA[x</a>',
      '<?xml',
      '<a',
      '< >',
      '</a>',
    ]) {
      expect(parseXml(broken)).toBeNull();
    }
    expect(parseXml('<a/>text after')?.name).toBe('a');
    expect(parseXml('<a/><b/>')?.name).toBe('a');
    expect(
      parseXml(`${'<a>'.repeat(MAX_XML_DEPTH + 1)}${'</a>'.repeat(MAX_XML_DEPTH + 1)}`),
    ).toBeNull();
  });
});

describe('junit reports', () => {
  it('reads pytest and jest reports and places failures on shared files', () => {
    const cases = parseJunit(PYTEST) ?? [];
    expect(cases.map((test) => [test.name, test.status])).toEqual([
      ['test_add', 'passed'],
      ['test_sub & more', 'failed'],
      ['test_skip', 'skipped'],
      ['test_error', 'failed'],
    ]);
    const resolve = resolver({
      'tests/test_math.py': 'math',
      'src/io.py': 'io',
      'src/sum.test.ts': 'sum',
    });
    expect(locateFailure(caseAt(cases, 1), resolve)).toEqual({ fileId: 'math', line: 8 });
    expect(locateFailure(caseAt(cases, 3), resolve)).toEqual({ fileId: 'io', line: 11 });
    const jest = parseJunit(JEST) ?? [];
    expect(jest[1]?.file).toBe('src/sum.test.ts');
    expect(locateFailure(caseAt(jest, 1), resolve)).toEqual({ fileId: 'sum', line: 3 });
    expect(locateFailure(caseAt(jest, 1), () => null)).toBeNull();
    expect(
      locateFailure({ ...caseAt(jest, 0), file: 'src/sum.test.ts', line: null }, resolve),
    ).toEqual({ fileId: 'sum', line: null });
    expect(parseJunit('<html/>')).toBeNull();
    expect(parseJunit('<testsuite name="x"><testcase lineno="5"/></testsuite>')?.[0]).toMatchObject(
      {
        name: '(unnamed test)',
        suite: 'x',
        line: 5,
      },
    );
    expect(locationsIn('see file:///tmp/a.py:3 and b.js:x')).toEqual([
      { path: '/tmp/a.py', line: 3 },
    ]);
  });

  it('summarises results, cleans text and caps the failure list', () => {
    const cases = parseJunit(PYTEST) ?? [];
    const results = summarise(cases, {
      at: 5,
      reports: 1,
      resolve: resolver({ 'tests/test_math.py': 'math' }),
      clean: (text) => text.replace(/\/home\/me\/project\//g, ''),
    });
    expect(results).toMatchObject({ passed: 1, failed: 2, skipped: 1, reports: 1 });
    expect(results.failures[0]).toMatchObject({ name: 'test_sub & more', fileId: 'math', line: 8 });
    expect(results.failures[1]?.message).toContain('File "src/io.py"');
    expect(results.failures[1]?.fileId).toBeNull();
    expect(resultsText(results)).toBe('1 passed, 2 failed, 1 skipped');
    expect(resultsText({ ...results, skipped: 0 })).toBe('1 passed, 2 failed');
    const many: TestCase[] = Array.from({ length: MAX_FAILURES + 5 }, (_, index) => ({
      name: `t${String(index)}`,
      suite: '',
      status: 'failed',
      message: '',
      details: '',
      file: null,
      line: null,
    }));
    const capped = summarise(many, {
      at: 1,
      reports: 1,
      resolve: () => null,
      clean: (text) => text,
    });
    expect(capped.failed).toBe(MAX_FAILURES + 5);
    expect(capped.failures).toHaveLength(MAX_FAILURES);
  });

  it('keeps the shared results host-written', () => {
    const doc = new Y.Doc();
    const host = new HostTestResults(doc);
    const results = summarise(parseJunit(JEST) ?? [], {
      at: 9,
      reports: 1,
      resolve: () => null,
      clean: (text) => text,
    });
    host.publish(results);
    expect(readTestResults(doc)).toEqual(results);
    expect(host.results()).toEqual(results);
    const guest = new Y.Doc();
    Y.applyUpdate(guest, Y.encodeStateAsUpdate(doc));
    guest.getMap(ROOM_MAPS.tests).set('results', { at: 1 });
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(guest));
    expect(readTestResults(doc)).toEqual(results);
    writeTestResults(doc, results);
    host.publish(null);
    expect(readTestResults(doc)).toBeNull();
    writeTestResults(doc, null);
    host.dispose();
  });

  it('tells readers when the shared results change', () => {
    const doc = new Y.Doc();
    const reader = new RoomTestResults(doc);
    const seen: (number | null)[] = [];
    reader.onDidChange.on((results) => seen.push(results?.failed ?? null));
    expect(reader.results()).toBeNull();
    const results = summarise(parseJunit(JEST) ?? [], {
      at: 1,
      reports: 1,
      resolve: () => null,
      clean: (text) => text,
    });
    writeTestResults(doc, results);
    writeTestResults(doc, null);
    reader.dispose();
    writeTestResults(doc, results);
    expect(seen).toEqual([1, null]);
    expect(reader.results()).toEqual(results);
  });
});
