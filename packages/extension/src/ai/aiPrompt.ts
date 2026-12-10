import type { AiLines } from '@coedit/core';

export const MAX_CONTEXT_CHARS = 60_000;
export const MAX_LISTED_PATHS = 300;
export const MAX_REPLY_CHARS = 100_000;
export const AI_CREDIT_EMAIL = 'ai@coedit.invalid';

export interface PromptFile {
  readonly path: string;
  readonly text: string;
}

export interface PromptInput {
  readonly asker: string;
  readonly request: string;
  readonly paths: readonly string[];
  readonly files: readonly PromptFile[];
  readonly focus: { readonly path: string; readonly lines: AiLines | null } | null;
  readonly thread: readonly string[];
  readonly direct: boolean;
}

export interface ProposedEdit {
  readonly path: string;
  readonly search: string;
  readonly replace: string;
}

export interface ParsedReply {
  readonly text: string;
  readonly edits: ProposedEdit[];
}

export const AI_INSTRUCTIONS = [
  'You are an AI assistant taking part in a live CoEdit session, where several people edit the same code together in VS Code.',
  'Answer the request briefly and concretely. Write plain text, not HTML.',
  'To change code, add one block per change in exactly this form:',
  'FILE: path/of/the/file',
  '<<<<<<< SEARCH',
  'the exact lines to replace, copied from the file',
  '=======',
  'the new lines',
  '>>>>>>> REPLACE',
  'The SEARCH part must match the file exactly and only once, so include enough lines to make it unique. Keep each block small.',
  'You can only change the files whose contents are shown below. You cannot create, rename or delete files; if that is needed, say so.',
  'Some values may be replaced by •••• because they are secrets. Never try to guess them.',
].join('\n');

function numbered(text: string, lines: AiLines | null): string {
  if (lines === null) {
    return text;
  }
  const all = text.split('\n');
  const from = Math.max(1, lines.start - 3);
  const to = Math.min(all.length, lines.end + 3);
  return all
    .slice(from - 1, to)
    .map((line, index) => `${String(from + index)}: ${line}`)
    .join('\n');
}

export function buildPrompt(input: PromptInput, mask: (text: string) => string): string {
  const parts: string[] = [AI_INSTRUCTIONS];
  parts.push(
    input.direct
      ? 'Your changes are applied to the shared files directly.'
      : 'Your changes are shown to the people in the session as suggestions they can accept or reject.',
  );
  const listed = input.paths.slice(0, MAX_LISTED_PATHS);
  parts.push(
    `Files shared in this session${input.paths.length > listed.length ? ' (first ' + String(listed.length) + ')' : ''}:\n${listed.join('\n')}`,
  );
  let budget = MAX_CONTEXT_CHARS;
  for (const file of input.files) {
    const text = mask(file.text);
    const shown =
      text.length <= budget ? text : `${text.slice(0, Math.max(0, budget))}\n[cut short]`;
    budget = Math.max(0, budget - shown.length);
    parts.push(`Contents of ${file.path}:\n<<<FILE\n${shown}\nFILE>>>`);
  }
  if (input.focus !== null) {
    const file = input.files.find((item) => item.path === input.focus?.path);
    if (input.focus.lines !== null && file !== undefined) {
      parts.push(
        `${input.asker} is looking at ${input.focus.path}, lines ${String(input.focus.lines.start)} to ${String(input.focus.lines.end)}:\n${mask(numbered(file.text, input.focus.lines))}`,
      );
    } else {
      parts.push(`${input.asker} is looking at ${input.focus.path}.`);
    }
  }
  if (input.thread.length > 0) {
    parts.push(`Earlier comments in this thread:\n${input.thread.map(mask).join('\n')}`);
  }
  parts.push(`Request from ${input.asker}:\n${mask(input.request)}`);
  return parts.join('\n\n');
}

const BLOCK =
  /(?:```[^\n]*\n)?FILE:[ \t]*([^\n]+?)[ \t]*\n(?:```[^\n]*\n)?<{7} ?SEARCH[^\n]*\n([\s\S]*?)\n?={7}[ \t]*\n([\s\S]*?)\n?>{7} ?REPLACE[^\n]*(?:\n```)?/g;

export function parseReply(raw: string): ParsedReply {
  const reply = raw.replace(/\r\n/g, '\n');
  const edits: ProposedEdit[] = [];
  const text = reply
    .replace(BLOCK, (_match, path: string, search: string, replace: string) => {
      const cleaned = path
        .trim()
        .replace(/^[`'"]+|[`'"]+$/g, '')
        .replace(/^\.\//, '');
      if (cleaned.length > 0 && search.length > 0) {
        edits.push({ path: cleaned, search, replace });
      }
      return '';
    })
    .replace(/```[a-zA-Z]*\n\s*```/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, edits };
}

export function locateEdit(
  content: string,
  edit: Pick<ProposedEdit, 'search' | 'replace'>,
): { from: number; to: number; insert: string } | null {
  const variants = content.includes('\r\n')
    ? [
        {
          search: edit.search.replace(/\n/g, '\r\n'),
          replace: edit.replace.replace(/\n/g, '\r\n'),
        },
        edit,
      ]
    : [edit];
  for (const variant of variants) {
    const from = content.indexOf(variant.search);
    if (from >= 0 && !content.includes(variant.search, from + 1)) {
      return { from, to: from + variant.search.length, insert: variant.replace };
    }
  }
  return null;
}

export function mentionedPaths(request: string, paths: readonly string[]): string[] {
  return paths.filter((path) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return request.includes(path) || (name.includes('.') && request.includes(name));
  });
}

export function commentQuestion(body: string): string | null {
  const match = /^\s*@ai\b[:,]?\s*([\s\S]*)$/i.exec(body);
  const question = match?.[1]?.trim() ?? '';
  return match === null ? null : question.length === 0 ? 'Please take a look at this.' : question;
}

export function replyWithNotes(text: string, failed: readonly string[], count: number): string {
  const notes: string[] = [];
  if (failed.length > 0) {
    notes.push(
      `I could not apply ${String(failed.length)} change${failed.length === 1 ? '' : 's'} (${[...new Set(failed)].join(', ')}): the code to replace was not found exactly once, or the file is not shared.`,
    );
  }
  const body = text.length > 0 ? text : count > 0 ? 'Here are my changes.' : '';
  return [body, ...notes].filter((part) => part.length > 0).join('\n\n');
}
