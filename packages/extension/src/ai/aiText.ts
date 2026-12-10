import {
  describeFileChange,
  type AiAskers,
  type AiError,
  type AiFileChange,
  type AiMessage,
  type AiState,
} from '@coedit/core';

export const MAX_PREVIEW_CHARS = 600;

export interface FileEntry {
  readonly id: string;
  readonly label: string;
  readonly preview: string;
}

export function fileEntries(files: ReadonlyMap<string, AiFileChange>): FileEntry[] {
  return [...files]
    .sort(([, left], [, right]) => left.at - right.at)
    .map(([id, change]) => {
      const label = describeFileChange(change);
      const content = change.content ?? '';
      return {
        id,
        label: label.charAt(0).toUpperCase() + label.slice(1),
        preview:
          content.length > MAX_PREVIEW_CHARS
            ? `${content.slice(0, MAX_PREVIEW_CHARS)}\n…`
            : content,
      };
    });
}

const ERROR_TEXT: Readonly<Record<AiError, string>> = {
  no_ai: 'There is no AI in this session. The host can invite one.',
  forbidden: 'The host has not allowed you to ask the AI.',
  busy: 'The AI is still working on your last request.',
  rate_limited: 'You have asked the AI a lot in the last hour. Try again later.',
  too_long: 'That request is too long or empty.',
  failed: 'The AI could not take that request.',
  not_found: 'That change was already accepted or declined.',
};

export const ASKERS_TEXT: Readonly<Record<AiAskers, string>> = {
  host: 'Only you',
  editors: 'Editors and people suggesting',
  everyone: 'Everyone, including viewers',
};

export const NO_MODELS =
  'No language models are available in VS Code. Install an extension that provides one, such as GitHub Copilot, and sign in to it.';

export const INVITE_CHOICE = 'Invite AI';

export const AI_FORBIDDEN = 'This relay does not allow AI in sessions.';

export const AI_PROVIDER_FORBIDDEN = 'This relay does not allow that AI provider.';

export const NO_ALLOWED_MODELS =
  'None of your AI models comes from a provider this relay allows. Connect an allowed provider with CoEdit: Connect an AI with Your Own Key.';

export function aiErrorText(error: AiError): string {
  return ERROR_TEXT[error];
}

export function inviteWarning(model: string, vendor: string): string {
  return `Invite ${model} into this session? People you allow can ask it for help. To answer, it is sent the request, the recent conversation and the shared files it is asked about, never protected files, with secret values masked. Requests go to ${vendor} and count towards your usage. Everyone in the session will see that an AI is present, and you can remove it at any time.`;
}

export function aiBanner(state: AiState): string {
  return `${state.name} is in this session. It sees only what people ask it about in shared files, never protected files. ${state.direct ? 'Its changes are applied directly.' : 'Its changes arrive as suggestions.'}`;
}

export function aiJoinedText(state: AiState, isHost: boolean): string {
  return isHost
    ? `${state.name} joined the session. Ask it from the AI view or start a comment with @AI.`
    : `The host invited ${state.name} into this session. ${aiBanner(state)}`;
}

export interface ChatView {
  readonly isHost: boolean;
  readonly ai: AiState | null;
  readonly canAsk: boolean;
  readonly messages: readonly ChatEntry[];
}

export interface ChatEntry {
  readonly id: string;
  readonly kind: AiMessage['kind'];
  readonly name: string;
  readonly text: string;
  readonly time: string;
  readonly suggestions: number;
  readonly mine: boolean;
}

export function chatEntries(
  messages: readonly [string, AiMessage][],
  userId: string,
  formatTime: (at: number) => string,
): ChatEntry[] {
  return messages.map(([id, message]) => ({
    id,
    kind: message.kind,
    name: message.name,
    text: message.text,
    time: formatTime(message.at),
    suggestions: message.suggestionIds.length,
    mine: message.authorId === userId,
  }));
}

export function chatHtml(nonce: string, cspSource: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
body { padding: 0 8px 8px; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
#banner { margin: 8px 0; padding: 6px 8px; border-left: 3px solid var(--vscode-notificationsInfoIcon-foreground); background: var(--vscode-textBlockQuote-background); }
#banner:empty { display: none; }
.message { margin: 8px 0; }
.meta { opacity: 0.75; font-size: 0.9em; }
.text { white-space: pre-wrap; word-break: break-word; margin-top: 2px; }
.reply .text { padding: 4px 6px; background: var(--vscode-editor-background); border-radius: 3px; }
.error .text { color: var(--vscode-errorForeground); }
textarea { width: 100%; box-sizing: border-box; min-height: 60px; resize: vertical; font-family: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); }
button { margin-top: 4px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: none; padding: 4px 10px; cursor: pointer; }
button.link { background: none; color: var(--vscode-textLink-foreground); padding: 0; }
#note { opacity: 0.8; margin-top: 4px; }
#files:empty { display: none; }
#files { margin: 8px 0; padding: 6px 8px; border: 1px solid var(--vscode-panel-border, transparent); }
.change { margin: 6px 0; }
.change pre { max-height: 160px; overflow: auto; margin: 4px 0; padding: 4px 6px; background: var(--vscode-textCodeBlock-background); white-space: pre-wrap; }
.change button + button { margin-left: 6px; }
button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
</style>
</head>
<body>
<div id="banner" role="status"></div>
<div id="messages" aria-live="polite"></div>
<div id="files" aria-label="File changes proposed by the AI"></div>
<div id="composer">
<textarea id="input" aria-label="Ask the AI" placeholder="Ask the AI. It sees the file you are in and any shared file you name."></textarea>
<button id="send">Ask</button>
</div>
<div id="note"></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const banner = document.getElementById('banner');
const list = document.getElementById('messages');
const composer = document.getElementById('composer');
const input = document.getElementById('input');
const note = document.getElementById('note');
const files = document.getElementById('files');
function send() {
  const text = input.value.trim();
  if (text.length > 0) {
    vscode.postMessage({ type: 'ask', text });
    input.value = '';
  }
}
document.getElementById('send').addEventListener('click', send);
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    send();
  }
});
window.addEventListener('message', (event) => {
  const view = event.data;
  banner.textContent = view.banner;
  list.replaceChildren();
  for (const entry of view.messages) {
    const item = document.createElement('div');
    item.className = 'message ' + entry.kind;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = entry.name + ' · ' + entry.time;
    const text = document.createElement('div');
    text.className = 'text';
    text.textContent = entry.text;
    item.append(meta, text);
    if (entry.suggestions > 0) {
      const review = document.createElement('button');
      review.className = 'link';
      review.textContent = 'Review ' + entry.suggestions + (entry.suggestions === 1 ? ' suggestion' : ' suggestions');
      review.addEventListener('click', () => vscode.postMessage({ type: 'review' }));
      item.append(review);
    }
    list.append(item);
  }
  files.replaceChildren();
  if (view.files.length > 0) {
    const title = document.createElement('div');
    title.className = 'meta';
    title.textContent = view.canReview ? 'File changes waiting for you' : 'File changes waiting for review';
    files.append(title);
  }
  for (const change of view.files) {
    const item = document.createElement('div');
    item.className = 'change';
    const label = document.createElement('div');
    label.textContent = change.label;
    item.append(label);
    if (change.preview.length > 0) {
      const preview = document.createElement('pre');
      preview.textContent = change.preview;
      item.append(preview);
    }
    if (view.canReview) {
      const accept = document.createElement('button');
      accept.textContent = 'Accept';
      accept.setAttribute('aria-label', 'Accept: ' + change.label);
      accept.addEventListener('click', () => vscode.postMessage({ type: 'file', id: change.id, accept: true }));
      const decline = document.createElement('button');
      decline.className = 'secondary';
      decline.textContent = 'Decline';
      decline.setAttribute('aria-label', 'Decline: ' + change.label);
      decline.addEventListener('click', () => vscode.postMessage({ type: 'file', id: change.id, accept: false }));
      item.append(accept, decline);
    }
    files.append(item);
  }
  composer.style.display = view.canAsk ? '' : 'none';
  note.replaceChildren();
  if (view.note.length > 0) {
    note.textContent = view.note;
  }
  if (view.invite) {
    const invite = document.createElement('button');
    invite.textContent = 'Invite an AI';
    invite.addEventListener('click', () => vscode.postMessage({ type: 'invite' }));
    note.append(document.createElement('br'), invite);
  }
});
vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}

export function chatNote(view: ChatView): string {
  if (view.ai === null) {
    return view.isHost
      ? 'Invite an AI to let people in the session ask it for help. It uses a language model you already have in VS Code.'
      : 'The host has not invited an AI into this session.';
  }
  if (view.ai.busy) {
    return `${view.ai.name} is working…`;
  }
  return view.canAsk ? '' : 'The host has not allowed you to ask the AI.';
}
