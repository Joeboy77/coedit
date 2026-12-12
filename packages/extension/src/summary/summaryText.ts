import {
  codeSpan,
  escapeInline,
  lineLabel,
  type ExportedThread,
} from '../comments/commentExport.js';
import type { FileStatus, FileSummary } from './sessionTracker.js';

export interface AcceptedChange {
  readonly path: string;
  readonly author: string;
  readonly acceptedBy: string;
  readonly original: string;
  readonly insert: string;
}

export interface AiRequest {
  readonly name: string;
  readonly text: string;
  readonly path: string | null;
}

export interface SessionSummary {
  readonly label: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly people: readonly string[];
  readonly files: readonly FileSummary[];
  readonly comments: readonly ExportedThread[];
  readonly accepted: readonly AcceptedChange[];
  readonly asked: readonly AiRequest[];
}

const MAX_SNIPPET = 80;
const MAX_REQUEST = 300;

export function listNames(names: readonly string[]): string {
  const shown = names.map(escapeInline);
  const last = shown.pop();
  if (last === undefined) {
    return 'nobody';
  }
  return shown.length === 0 ? last : `${shown.join(', ')} and ${last}`;
}

function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const characters = Array.from(flat);
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : flat;
}

export function durationText(milliseconds: number): string {
  const minutes = Math.max(1, Math.round(milliseconds / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const minuteText = `${String(rest)} minute${rest === 1 ? '' : 's'}`;
  if (hours === 0) {
    return minuteText;
  }
  const hourText = `${String(hours)} hour${hours === 1 ? '' : 's'}`;
  return rest === 0 ? hourText : `${hourText} ${minuteText}`;
}

const STATUS_TEXT: Readonly<Record<FileStatus, string>> = {
  edited: '',
  created: ' (new)',
  deleted: ' (deleted)',
  renamed: ' (renamed)',
};

function fileLine(file: FileSummary): string {
  const path =
    file.from === null ? codeSpan(file.path) : `${codeSpan(file.from)} → ${codeSpan(file.path)}`;
  const lines =
    file.lines === null
      ? ''
      : `, +${String(file.lines.added)} −${String(file.lines.removed)} lines`;
  return `- ${path}${STATUS_TEXT[file.status]}${lines}, by ${listNames(file.people)}`;
}

function commentLine(thread: ExportedThread): string {
  const [first, ...replies] = thread.comments;
  const body = first === undefined ? '' : oneLine(first.body, MAX_REQUEST);
  const more =
    replies.length === 0
      ? ''
      : ` (${String(replies.length)} ${replies.length === 1 ? 'reply' : 'replies'})`;
  return `- ${codeSpan(thread.path)}, ${lineLabel(thread)}: **${escapeInline(first?.name ?? 'Someone')}**: ${escapeInline(body)}${more}`;
}

function acceptedLine(change: AcceptedChange): string {
  const original = oneLine(change.original, MAX_SNIPPET);
  const insert = oneLine(change.insert, MAX_SNIPPET);
  const what =
    original.length === 0 && insert.length === 0
      ? 'changed spacing'
      : original.length === 0
        ? `added ${codeSpan(insert)}`
        : insert.length === 0
          ? `removed ${codeSpan(original)}`
          : `${codeSpan(original)} → ${codeSpan(insert)}`;
  const reviewer =
    change.acceptedBy === change.author ? '' : `, accepted by ${escapeInline(change.acceptedBy)}`;
  return `- ${codeSpan(change.path)}: ${what}, by ${escapeInline(change.author)}${reviewer}`;
}

function requestLine(request: AiRequest): string {
  const about = request.path === null ? '' : ` about ${codeSpan(request.path)}`;
  return `- **${escapeInline(request.name)}**${about}: ${escapeInline(oneLine(request.text, MAX_REQUEST))}`;
}

function section(title: string, lines: readonly string[]): string[] {
  return lines.length === 0 ? [] : [`## ${title}`, '', ...lines, ''];
}

export function maskSummary(
  summary: SessionSummary,
  mask: (text: string) => string,
): SessionSummary {
  return {
    ...summary,
    comments: summary.comments.map((thread) => ({
      ...thread,
      comments: thread.comments.map((comment) => ({ ...comment, body: mask(comment.body) })),
    })),
    accepted: summary.accepted.map((change) => ({
      ...change,
      original: mask(change.original),
      insert: mask(change.insert),
    })),
    asked: summary.asked.map((request) => ({ ...request, text: mask(request.text) })),
  };
}

export function isEmptySummary(summary: SessionSummary): boolean {
  return (
    summary.files.length + summary.comments.length + summary.accepted.length === 0 &&
    summary.asked.length === 0
  );
}

export function summaryMarkdown(summary: SessionSummary, dateOf: (at: number) => string): string {
  const files = summary.files.map(fileLine);
  return [
    `# CoEdit session: ${escapeInline(summary.label)}`,
    '',
    `${listNames(summary.people)} worked together for ${durationText(summary.endedAt - summary.startedAt)} on ${dateOf(summary.startedAt)}.`,
    '',
    ...section('Files changed', files.length === 0 ? ['No shared files changed.'] : files),
    ...section('Open comments', summary.comments.map(commentLine)),
    ...section('Accepted suggestions', summary.accepted.map(acceptedLine)),
    ...section('AI requests', summary.asked.map(requestLine)),
  ].join('\n');
}
