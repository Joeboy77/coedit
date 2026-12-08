import type { LogLine } from './redactingLog.js';

export const ISSUES_URL = 'https://github.com/Joeboy77/coedit/issues/new';
export const MAX_REPORT_LINES = 40;
export const MAX_REPORT_BODY = 6000;

export interface ProblemDetails {
  readonly message: string | null;
  readonly extensionVersion: string;
  readonly editorVersion: string;
  readonly platform: string;
  readonly lines: readonly LogLine[];
}

const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/#k=[A-Za-z0-9_-]+/g, '#k=[redacted]'],
  [/([?&](?:i|invite|token|key|t)=)[^&\s#]+/gi, '$1[redacted]'],
  [/Bearer\s+\S+/gi, 'Bearer [redacted]'],
];

export function scrubReportText(text: string, homeDir: string | null): string {
  let clean = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    clean = clean.replace(pattern, replacement);
  }
  if (homeDir !== null && homeDir.length > 1) {
    clean = clean.split(homeDir).join('~');
  }
  return clean;
}

export class RecentLines {
  private readonly kept: LogLine[] = [];

  constructor(private readonly limit = MAX_REPORT_LINES) {}

  add(line: LogLine): void {
    if (line.level === 'debug') {
      return;
    }
    this.kept.push(line);
    if (this.kept.length > this.limit) {
      this.kept.shift();
    }
  }

  lines(): readonly LogLine[] {
    return [...this.kept];
  }
}

function fenced(lines: readonly LogLine[]): string {
  return lines.map((line) => `[${line.level}] ${line.message}`).join('\n');
}

export function problemReportBody(details: ProblemDetails, homeDir: string | null): string {
  const header = [
    '### What happened',
    '',
    details.message === null
      ? 'Describe what you were doing.'
      : scrubReportText(details.message, homeDir),
    '',
    '### Versions',
    '',
    `- CoEdit ${details.extensionVersion}`,
    `- VS Code ${details.editorVersion}`,
    `- ${details.platform}`,
    '',
    '### Recent log',
    '',
    'Check this log before you submit: remove anything you do not want to be public.',
    '',
  ].join('\n');
  let lines = [...details.lines];
  const build = (): string =>
    `${header}\`\`\`text\n${scrubReportText(fenced(lines), homeDir)}\n\`\`\`\n`;
  let body = build();
  while (body.length > MAX_REPORT_BODY && lines.length > 0) {
    lines = lines.slice(1);
    body = build();
  }
  return body;
}

export function problemReportUrl(details: ProblemDetails, homeDir: string | null): string {
  const title =
    details.message === null ? 'Problem report' : scrubReportText(details.message, homeDir);
  const url = new URL(ISSUES_URL);
  url.searchParams.set('title', title.length > 120 ? `${title.slice(0, 117)}...` : title);
  url.searchParams.set('labels', 'bug');
  url.searchParams.set('body', problemReportBody(details, homeDir));
  return url.toString();
}
