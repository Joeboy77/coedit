import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

export const WEB_ASSETS = {
  'app.js': 'text/javascript; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
} as const;

export type WebAssetName = keyof typeof WEB_ASSETS;

export const NONCE_PLACEHOLDER = '__COEDIT_NONCE__';
export const PORTS_ORIGIN_PLACEHOLDER = '__COEDIT_PORTS_ORIGIN__';

interface Asset {
  readonly body: Buffer;
  readonly gzipped: Buffer;
  readonly etag: string;
  readonly contentType: string;
}

function asset(body: Buffer, contentType: string): Asset {
  return {
    body,
    gzipped: gzipSync(body, { level: 9 }),
    etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`,
    contentType,
  };
}

function socketOrigin(publicUrl: string): string {
  const url = new URL(publicUrl);
  return `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`;
}

export class WebClient {
  private constructor(
    private readonly page: string,
    private readonly assets: ReadonlyMap<WebAssetName, Asset>,
    private readonly policy: string,
    private readonly openerPolicy: 'same-origin' | 'same-origin-allow-popups',
  ) {}

  static async load(
    directory: string,
    publicUrl: string,
    portsOrigin: string | null = null,
  ): Promise<WebClient | null> {
    try {
      const template = await readFile(join(directory, 'index.html'), 'utf8');
      const page = template.replaceAll(PORTS_ORIGIN_PLACEHOLDER, portsOrigin ?? '');
      const assets = new Map<WebAssetName, Asset>();
      for (const [name, contentType] of Object.entries(WEB_ASSETS) as [WebAssetName, string][]) {
        assets.set(name, asset(await readFile(join(directory, 'assets', name)), contentType));
      }
      const policy = [
        "default-src 'none'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "style-src 'self' 'nonce-%NONCE%'",
        `connect-src 'self' ${socketOrigin(publicUrl)}`,
        "img-src 'self' data:",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; ');
      return new WebClient(
        page,
        assets,
        policy,
        portsOrigin === null ? 'same-origin' : 'same-origin-allow-popups',
      );
    } catch {
      return null;
    }
  }

  sendPage(response: ServerResponse): void {
    const nonce = randomBytes(18).toString('base64');
    const body = Buffer.from(this.page.replaceAll(NONCE_PLACEHOLDER, nonce));
    response.writeHead(200, {
      'cache-control': 'no-store',
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(body.length),
      'content-security-policy': this.policy.replace('%NONCE%', nonce),
      'cross-origin-opener-policy': this.openerPolicy,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    response.end(body);
  }

  sendAsset(request: IncomingMessage, response: ServerResponse, name: WebAssetName): void {
    const found = this.assets.get(name);
    if (found !== undefined) {
      this.send(request, response, found, { 'cache-control': 'no-cache' });
    }
  }

  private send(
    request: IncomingMessage,
    response: ServerResponse,
    file: Asset,
    headers: Readonly<Record<string, string>>,
  ): void {
    const common = {
      ...headers,
      etag: file.etag,
      vary: 'accept-encoding',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    };
    if (request.headers['if-none-match'] === file.etag) {
      response.writeHead(304, common);
      response.end();
      return;
    }
    const gzip = /\bgzip\b/.test(request.headers['accept-encoding'] ?? '');
    const body = gzip ? file.gzipped : file.body;
    response.writeHead(200, {
      ...common,
      'content-type': file.contentType,
      'content-length': String(body.length),
      ...(gzip ? { 'content-encoding': 'gzip' } : {}),
    });
    response.end(body);
  }
}
