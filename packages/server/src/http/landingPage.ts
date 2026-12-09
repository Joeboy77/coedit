import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';

export interface LandingPageOptions {
  readonly publicUrl: string;
  readonly extensionId: string;
  readonly webClient?: boolean;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => `&#${String(character.charCodeAt(0))};`);
}

export function landingPageHtml(options: LandingPageOptions, nonce: string): string {
  const config = escapeHtml(
    JSON.stringify({ server: options.publicUrl, extension: options.extensionId }),
  );
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Join a CoEdit session</title>
<style nonce="${nonce}">
body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;line-height:1.5;color:#1f2328;background:#fff}
@media (prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}a{color:#58a6ff}}
a.button{display:inline-block;padding:.6rem 1.1rem;border-radius:6px;background:#1c7edf;color:#fff;text-decoration:none;font-weight:600}
p.note{font-size:.9rem;opacity:.75}
</style>
</head>
<body data-config="${config}">
<h1>Join a CoEdit session</h1>
<p id="status">Opening VS Code…</p>
<p><a class="button" id="open" href="#">Open in VS Code</a></p>
${options.webClient === true ? '<p><a id="web" href="#">Join in this browser instead</a></p>' : ''}
<p class="note">You need VS Code with the CoEdit extension installed. The session key stays in this page and is passed straight to VS Code. It is never sent to the server.</p>
<script nonce="${nonce}">
(function () {
  var config = JSON.parse(document.body.dataset.config);
  var parts = location.pathname.split('/');
  var room = parts[parts.length - 1];
  var invite = new URLSearchParams(location.search).get('i');
  var fragment = location.hash.slice(1);
  var status = document.getElementById('status');
  var link = document.getElementById('open');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(room) || !invite || !/^k=[A-Za-z0-9_-]+$/.test(fragment)) {
    status.textContent = 'This invite link is incomplete. Ask the host to send it again.';
    link.remove();
    return;
  }
  var target = 'vscode://' + config.extension + '/join?' + new URLSearchParams({ s: config.server, r: room, i: invite }).toString() + '#' + fragment;
  var web = document.getElementById('web');
  if (web) {
    web.href = '/w/' + room + '?' + new URLSearchParams({ i: invite }).toString() + '#' + fragment;
  }
  history.replaceState(null, '', location.pathname);
  link.href = target;
  location.href = target;
})();
</script>
</body>
</html>
`;
}

export function sendLandingPage(response: ServerResponse, options: LandingPageOptions): void {
  const nonce = randomBytes(16).toString('base64');
  response.writeHead(200, {
    'cache-control': 'no-store',
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  response.end(landingPageHtml(options, nonce));
}
