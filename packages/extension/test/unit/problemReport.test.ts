import { describe, expect, it } from 'vitest';
import {
  ISSUES_URL,
  MAX_REPORT_BODY,
  MAX_REPORT_LINES,
  problemReportBody,
  problemReportUrl,
  RecentLines,
  scrubReportText,
  type ProblemDetails,
} from '../../src/log/problemReport.js';

const HOME = '/Users/ama';

function details(overrides: Partial<ProblemDetails> = {}): ProblemDetails {
  return {
    message: 'Could not open notes.md',
    extensionVersion: '1.1.0',
    editorVersion: '1.149.0',
    platform: 'darwin arm64',
    lines: [{ level: 'warn', message: `Reading ${HOME}/work/notes.md failed` }],
    ...overrides,
  };
}

describe('problem reports', () => {
  it('remove keys, invite tokens, bearer tokens and the home folder', () => {
    const text = `Joined https://relay.example/join/r1?i=secretInvite#k=roomKey with Bearer abc.def at ${HOME}/x`;
    const clean = scrubReportText(text, HOME);
    expect(clean).not.toMatch(/secretInvite|roomKey|abc\.def|\/Users\/ama/);
    expect(clean).toContain('?i=[redacted]#k=[redacted]');
    expect(clean).toContain('Bearer [redacted]');
    expect(clean).toContain('~/x');
    expect(scrubReportText('/ nothing', '/')).toBe('/ nothing');
    expect(scrubReportText(`${HOME}/y`, null)).toBe(`${HOME}/y`);
  });

  it('keep only the latest non-debug lines', () => {
    const recent = new RecentLines(2);
    recent.add({ level: 'debug', message: 'noise' });
    recent.add({ level: 'info', message: 'one' });
    recent.add({ level: 'warn', message: 'two' });
    recent.add({ level: 'error', message: 'three' });
    expect(recent.lines().map((line) => line.message)).toEqual(['two', 'three']);
    expect(new RecentLines().lines()).toEqual([]);
    expect(MAX_REPORT_LINES).toBeGreaterThan(0);
  });

  it('describe the problem, versions and log', () => {
    const body = problemReportBody(details(), HOME);
    expect(body).toContain('Could not open notes.md');
    expect(body).toContain('- CoEdit 1.1.0');
    expect(body).toContain('- VS Code 1.149.0');
    expect(body).toContain('[warn] Reading ~/work/notes.md failed');
    expect(problemReportBody(details({ message: null }), HOME)).toContain(
      'Describe what you were doing.',
    );
  });

  it('drop the oldest lines to keep the body short', () => {
    const lines = Array.from({ length: 200 }, (_, index) => ({
      level: 'info' as const,
      message: `line ${String(index)} ${'x'.repeat(80)}`,
    }));
    const body = problemReportBody(details({ lines }), HOME);
    expect(body.length).toBeLessThanOrEqual(MAX_REPORT_BODY);
    expect(body).toContain('line 199');
    expect(body).not.toContain('line 0 ');
  });

  it('open a prefilled issue with a short title', () => {
    const url = new URL(problemReportUrl(details({ message: 'y'.repeat(300) }), HOME));
    expect(`${url.origin}${url.pathname}`).toBe(ISSUES_URL);
    expect(url.searchParams.get('title')).toHaveLength(120);
    expect(url.searchParams.get('labels')).toBe('bug');
    expect(url.searchParams.get('body')).toContain('### Recent log');
    const untitled = new URL(problemReportUrl(details({ message: null }), HOME));
    expect(untitled.searchParams.get('title')).toBe('Problem report');
  });
});
