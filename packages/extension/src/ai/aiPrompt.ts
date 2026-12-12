import { MAX_AI_FILE_CONTENT, type AiLines } from '@coedit/core';

export const MAX_CONTEXT_CHARS = 60_000;
export const MAX_LISTED_PATHS = 300;
export const MAX_REPLY_CHARS = 100_000;
export const AI_CREDIT_EMAIL = 'ai@coedit.invalid';
export const MAX_HISTORY_MESSAGES = 12;
export const MAX_HISTORY_ENTRY = 1_500;
export const MAX_HISTORY_CHARS = 8_000;

export interface HistoryEntry {
  readonly name: string;
  readonly text: string;
}

export type ProposedFileOp =
  | { readonly kind: 'create'; readonly path: string; readonly content: string }
  | { readonly kind: 'delete'; readonly path: string }
  | { readonly kind: 'rename'; readonly path: string; readonly to: string };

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
  readonly history: readonly HistoryEntry[];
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
  readonly fileOps: ProposedFileOp[];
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
  'You can only change the files whose contents are shown below.',
  'To create a new file, write:',
  'CREATE FILE: path/of/the/new/file',
  '<<<<<<< CONTENT',
  'the whole contents of the new file',
  '>>>>>>> END',
  'To delete a shared file, write a line: DELETE FILE: path/of/the/file',
  'To rename or move a shared file, write a line: RENAME FILE: old/path -> new/path',
  'Creating, deleting and renaming files always waits for someone in the session to accept it.',
  'The conversation so far is shown so you can follow up on earlier requests.',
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
  const history = recentHistory(
    input.history.map((entry) => ({ name: entry.name, text: mask(entry.text) })),
  );
  if (history.length > 0) {
    parts.push(
      `Conversation so far, oldest first:\n${history.map((entry) => `${entry.name}: ${entry.text}`).join('\n')}`,
    );
  }
  if (input.thread.length > 0) {
    parts.push(`Earlier comments in this thread:\n${input.thread.map(mask).join('\n')}`);
  }
  parts.push(`Request from ${input.asker}:\n${mask(input.request)}`);
  return parts.join('\n\n');
}

export function recentHistory(entries: readonly HistoryEntry[]): HistoryEntry[] {
  const kept: HistoryEntry[] = [];
  let budget = MAX_HISTORY_CHARS;
  for (const entry of entries.slice(-MAX_HISTORY_MESSAGES).reverse()) {
    const text =
      entry.text.length > MAX_HISTORY_ENTRY
        ? `${entry.text.slice(0, MAX_HISTORY_ENTRY)} [cut short]`
        : entry.text;
    if (text.length > budget) {
      break;
    }
    budget -= text.length;
    kept.push({ name: entry.name, text });
  }
  return kept.reverse();
}

function cleanPath(path: string): string {
  return path
    .trim()
    .replace(/^[`'"]+|[`'"]+$/g, '')
    .replace(/^\.\//, '');
}

const CREATE =
  /(?:```[^\n]*\n)?CREATE FILE:[ \t]*([^\n]+?)[ \t]*\n(?:```[^\n]*\n)?<{7} ?CONTENT[^\n]*\n([\s\S]*?)\n?>{7} ?END[^\n]*(?:\n```)?/g;
const DELETE = /^[ \t]*DELETE FILE:[ \t]*([^\n]+?)[ \t]*$/gm;
const RENAME = /^[ \t]*RENAME FILE:[ \t]*([^\n]+?)[ \t]*->[ \t]*([^\n]+?)[ \t]*$/gm;

const BLOCK =
  /(?:```[^\n]*\n)?FILE:[ \t]*([^\n]+?)[ \t]*\n(?:```[^\n]*\n)?<{7} ?SEARCH[^\n]*\n([\s\S]*?)\n?={7}[ \t]*\n([\s\S]*?)\n?>{7} ?REPLACE[^\n]*(?:\n```)?/g;

export function parseReply(raw: string): ParsedReply {
  const reply = raw.replace(/\r\n/g, '\n');
  const edits: ProposedEdit[] = [];
  const fileOps: ProposedFileOp[] = [];
  const text = reply
    .replace(CREATE, (_match, path: string, content: string) => {
      const cleaned = cleanPath(path);
      if (cleaned.length > 0 && content.length <= MAX_AI_FILE_CONTENT) {
        fileOps.push({ kind: 'create', path: cleaned, content });
      }
      return '';
    })
    .replace(BLOCK, (_match, path: string, search: string, replace: string) => {
      const cleaned = cleanPath(path);
      if (cleaned.length > 0 && search.length > 0) {
        edits.push({ path: cleaned, search, replace });
      }
      return '';
    })
    .replace(RENAME, (_match, path: string, to: string) => {
      const from = cleanPath(path);
      const target = cleanPath(to);
      if (from.length > 0 && target.length > 0) {
        fileOps.push({ kind: 'rename', path: from, to: target });
      }
      return '';
    })
    .replace(DELETE, (_match, path: string) => {
      const cleaned = cleanPath(path);
      if (cleaned.length > 0) {
        fileOps.push({ kind: 'delete', path: cleaned });
      }
      return '';
    })
    .replace(/```[a-zA-Z]*\n\s*```/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, edits, fileOps };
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

export function replyWithNotes(
  text: string,
  failed: readonly string[],
  count: number,
  refused: readonly string[] = [],
  locked: readonly string[] = [],
): string {
  const notes: string[] = [];
  if (refused.length > 0) {
    notes.push(
      `I could not propose ${String(refused.length)} file change${refused.length === 1 ? '' : 's'} (${refused.join(', ')}): the path is not shared, is protected, or already exists.`,
    );
  }
  if (locked.length > 0) {
    notes.push(
      `I left out ${String(locked.length)} change${locked.length === 1 ? '' : 's'} (${[...new Set(locked)].join(', ')}): someone locked those lines.`,
    );
  }
  if (failed.length > 0) {
    notes.push(
      `I could not apply ${String(failed.length)} change${failed.length === 1 ? '' : 's'} (${[...new Set(failed)].join(', ')}): the code to replace was not found exactly once, or the file is not shared.`,
    );
  }
  const body = text.length > 0 ? text : count > 0 ? 'Here are my changes.' : '';
  return [body, ...notes].filter((part) => part.length > 0).join('\n\n');
}
