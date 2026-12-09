import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { githubVerifier } from '../src/auth/github.js';

let server: Server | null = null;

afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (server === null) {
      resolve();
      return;
    }
    server.close(() => {
      resolve();
    });
  });
  server = null;
});

async function fakeGitHub(
  handle: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  server = createServer(handle);
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${String(port)}/`;
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

describe('githubVerifier', () => {
  it('reads the login and avatar of the token owner', async () => {
    const seen: (string | undefined)[] = [];
    const url = await fakeGitHub((request, response) => {
      seen.push(request.url, request.headers.authorization, request.headers['user-agent']);
      if (request.url === '/user') {
        json(response, 200, {
          login: 'ada-l',
          avatar_url: 'https://avatars.example.com/u/1',
          id: 1,
        });
      } else {
        json(response, 403, { message: 'Missing scope' });
      }
    });

    await expect(githubVerifier(url)('token-1')).resolves.toEqual({
      account: { login: 'ada-l', avatarUrl: 'https://avatars.example.com/u/1' },
      emailDomains: [],
      orgs: [],
    });
    expect(seen.slice(0, 3)).toEqual(['/user', 'Bearer token-1', 'coedit-relay']);
  });

  it('reads verified email domains and organisations when the token allows', async () => {
    const url = await fakeGitHub((request, response) => {
      if (request.url === '/user') {
        json(response, 200, { login: 'ada-l', avatar_url: 'https://avatars.example.com/u/1' });
      } else if (request.url === '/user/emails') {
        json(response, 200, [
          { email: 'ada@Example.com', verified: true, primary: true },
          { email: 'ada@other.example.org', verified: false },
          { email: 'second@example.com', verified: true },
          { email: 'broken', verified: true },
        ]);
      } else {
        json(response, 200, [{ login: 'Acme' }, { login: 'tools-team' }]);
      }
    });

    await expect(githubVerifier(url)('token-1')).resolves.toEqual({
      account: { login: 'ada-l', avatarUrl: 'https://avatars.example.com/u/1' },
      emailDomains: ['example.com'],
      orgs: ['acme', 'tools-team'],
    });
  });

  it.each([
    ['a rejected token', 401, { message: 'Bad credentials' }],
    ['an unexpected answer', 200, { login: 7 }],
    ['an avatar that is not https', 200, { login: 'a', avatar_url: 'http://x.example.com/a' }],
    ['an invalid login', 200, { login: 'a/b', avatar_url: 'https://x.example.com/a' }],
  ])('returns null for %s', async (_label, status, body) => {
    const url = await fakeGitHub((_request, response) => {
      json(response, status, body);
    });

    await expect(githubVerifier(url)('token')).resolves.toBeNull();
  });

  it('returns null when GitHub cannot be reached', async () => {
    await expect(githubVerifier('http://127.0.0.1:9')('token')).resolves.toBeNull();
  });
});
