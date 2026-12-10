import type { AiAskers, AiError, AiMessage, AiState } from '@coedit/core';

const ERROR_TEXT: Readonly<Record<AiError, string>> = {
  no_ai: 'There is no AI in this session. The host can invite one.',
  forbidden: 'The host has not allowed you to ask the AI.',
  busy: 'The AI is still working on your last request.',
  rate_limited: 'You have asked the AI a lot in the last hour. Try again later.',
  too_long: 'That request is too long or empty.',
  failed: 'The AI could not take that request.',
};

export const ASKERS_TEXT: Readonly<Record<AiAskers, string>> = {
  host: 'Only you',
  editors: 'Editors and people suggesting',
  everyone: 'Everyone, including viewers',
};

export const NO_MODELS =
  'No language models are available in VS Code. Install an extension that provides one, such as GitHub Copilot, and sign in to it.';

export const INVITE_CHOICE = 'Invite AI';

export function aiErrorText(error: AiError): string {
  return ERROR_TEXT[error];
}

export function inviteWarning(model: string): string {
  return `Invite ${model} into this session? People you allow can ask it for help. To answer, it is sent the request and the shared files it is asked about, never protected files, with secret values masked. Requests use your access to ${model} and count towards your usage. Everyone in the session will see that an AI is present, and you can remove it at any time.`;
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
</style>
</head>
<body>
<div id="banner" role="status"></div>
<div id="messages" aria-live="polite"></div>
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
