import { clockText, elapsedMs, type InterviewState } from '@coedit/core';

export const CLASSROOM_ON_TEXT =
  'Classroom mode is on. People who join are offered as viewers first, can raise a hand, and get their own private copy of each exercise.';

export function folderName(name: string, taken: ReadonlySet<string>): string {
  const base =
    name
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\p{Cc}+/gu, '-')
      .replace(/^\.+/, '')
      .trim()
      .slice(0, 60) || 'student';
  let candidate = base;
  for (let index = 2; taken.has(candidate.toLowerCase()); index += 1) {
    candidate = `${base} (${String(index)})`;
  }
  return candidate;
}

export function safeRelativePath(path: string): string | null {
  const segments = path.split('/');
  if (
    path.length === 0 ||
    path.startsWith('/') ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..') ||
    /[\\:]|\p{Cc}/u.test(path)
  ) {
    return null;
  }
  return segments.join('/');
}

export interface SummaryInput {
  readonly title: string;
  readonly interview: InterviewState;
  readonly now: number;
  readonly participants: readonly string[];
  readonly changes: ReadonlyMap<string, ReadonlySet<string>>;
  readonly notes: string;
  readonly formatTime: (at: number) => string;
}

export function interviewSummary(input: SummaryInput): string {
  const { interview } = input;
  const lines = [
    `# ${input.title}`,
    '',
    `- Started: ${input.formatTime(interview.startedAt)}`,
    `- Ended: ${input.formatTime(interview.endedAt ?? input.now)}`,
    `- Length: ${clockText(elapsedMs(interview, input.now))}${
      interview.durationMs === null ? '' : ` of ${clockText(interview.durationMs)} planned`
    }`,
    '',
    '## People',
    '',
    ...(input.participants.length === 0
      ? ['- Nobody else joined.']
      : input.participants.map((name) => `- ${name}`)),
    '',
    '## Files changed',
    '',
    ...(input.changes.size === 0
      ? ['- No shared file was changed.']
      : [...input.changes]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([path, people]) => `- ${path}: ${[...people].sort().join(', ')}`)),
    '',
    '## Private notes',
    '',
    input.notes.trim().length === 0 ? '_No notes._' : input.notes.trim(),
    '',
  ];
  return lines.join('\n');
}
