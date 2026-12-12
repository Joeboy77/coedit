import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { landingPageHtml } from '../src/http/landingPage.js';
import { WebClient } from '../src/http/webClient.js';

function webDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'coedit-web-'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(
    join(root, 'index.html'),
    '<!DOCTYPE html><meta name="coedit-style-nonce" content="__COEDIT_NONCE__"><meta name="coedit-ports-origin" content="__COEDIT_PORTS_ORIGIN__"><title>CoEdit</title>',
  );
  writeFileSync(join(root, 'assets', 'app.js'), 'console.log("coedit");'.repeat(50));
  writeFileSync(join(root, 'assets', 'app.css'), 'body{margin:0}');
  return root;
}

interface Captured {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

function respond(
  send: (request: never, response: never) => void,
  headers: Record<string, string> = {},
): Captured {
  const captured: Captured = { status: 0, headers: {}, body: Buffer.alloc(0) };
  const response = {
    writeHead: (status: number, sent: Record<string, string>) => {
      captured.status = status;
      captured.headers = sent;
    },
    end: (body?: Buffer) => {
      captured.body = body ?? Buffer.alloc(0);
    },
  };
  send({ headers } as never, response as never);
  return captured;
}

describe('web client', () => {
  it('serves the page with a strict policy that only allows this relay', async () => {
    const client = await WebClient.load(webDir(), 'https://relay.example.com');
    expect(client).not.toBeNull();
    const page = respond((_request, response) => {
      client?.sendPage(response);
    });
    expect(page.status).toBe(200);
    expect(page.body.toString()).toContain('<title>CoEdit</title>');
    const nonce = /content="([^"]+)"/.exec(page.body.toString())?.[1] ?? '';
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{24}$/);
    expect(page.headers['content-security-policy']).toBe(
      `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'nonce-${nonce}'; connect-src 'self' wss://relay.example.com; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    const again = respond((_request, response) => {
      client?.sendPage(response);
    });
    expect(again.body.toString()).not.toContain(nonce);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
  });

  it('names the ports origin and lets the page keep its popups only when one is set', async () => {
    const pageWith = async (portsOrigin: string | null): Promise<Captured> => {
      const client = await WebClient.load(webDir(), 'https://relay.example.com', portsOrigin);
      return respond((_request, response) => {
        client?.sendPage(response);
      });
    };
    const without = await pageWith(null);
    expect(without.body.toString()).toContain('name="coedit-ports-origin" content=""');
    expect(without.headers['cross-origin-opener-policy']).toBe('same-origin');
    const withPorts = await pageWith('https://ports.example.com');
    expect(withPorts.body.toString()).toContain('content="https://ports.example.com"');
    expect(withPorts.headers['cross-origin-opener-policy']).toBe('same-origin-allow-popups');
  });

  it('compresses assets when asked and answers repeat requests with 304', async () => {
    const client = await WebClient.load(webDir(), 'http://127.0.0.1:8080');
    const plain = respond((request, response) => {
      client?.sendAsset(request, response, 'app.js');
    });
    expect(plain.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(plain.headers['content-encoding']).toBeUndefined();
    const gzipped = respond(
      (request, response) => {
        client?.sendAsset(request, response, 'app.js');
      },
      { 'accept-encoding': 'gzip, br' },
    );
    expect(gzipped.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(gzipped.body).equals(plain.body)).toBe(true);
    expect(gzipped.body.length).toBeLessThan(plain.body.length);
    const etag = plain.headers['etag'] ?? '';
    const again = respond(
      (request, response) => {
        client?.sendAsset(request, response, 'app.css');
      },
      { 'if-none-match': etag },
    );
    expect(again.status).toBe(200);
    const cached = respond(
      (request, response) => {
        client?.sendAsset(request, response, 'app.js');
      },
      { 'if-none-match': etag },
    );
    expect(cached.status).toBe(304);
    expect(cached.body.length).toBe(0);
  });

  it('is unavailable when the files are missing', async () => {
    expect(await WebClient.load(join(tmpdir(), 'coedit-no-web-client'), 'http://x')).toBeNull();
  });

  it('offers the browser on the landing page only when it is available', () => {
    const options = { publicUrl: 'https://relay.example.com', extensionId: 'a.b' };
    expect(landingPageHtml({ ...options, webClient: true }, 'n')).toContain('Join in this browser');
    expect(landingPageHtml(options, 'n')).not.toContain('Join in this browser');
  });
});
