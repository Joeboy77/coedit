import type { ServerResponse } from 'node:http';

const PAGE_HEADERS = {
  'cache-control': 'no-store',
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
} as const;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function sendRedirect(response: ServerResponse, location: string): void {
  response.writeHead(302, {
    location,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  response.end();
}

export function sendSsoPage(response: ServerResponse, signedIn: boolean, ssoName: string): void {
  const title = signedIn ? 'Signed in' : 'Sign-in failed';
  const body = signedIn
    ? `You signed in with ${escapeHtml(ssoName)}. Go back to VS Code; CoEdit continues on its own.`
    : `CoEdit could not sign you in with ${escapeHtml(ssoName)}. Go back to VS Code and try again.`;
  response.writeHead(signedIn ? 200 : 400, PAGE_HEADERS);
  response.end(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>CoEdit: ${title}</title><style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}</style></head><body><h1>${title}</h1><p>${body}</p></body></html>`,
  );
}

export function sendNdjson(response: ServerResponse, lines: readonly unknown[]): void {
  response.writeHead(200, {
    'cache-control': 'no-store',
    'content-type': 'application/x-ndjson; charset=utf-8',
    'x-content-type-options': 'nosniff',
  });
  response.end(lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
}
