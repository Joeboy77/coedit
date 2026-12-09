import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  generateDeviceKeyPair,
  PROTOCOL_VERSION,
  signChallenge,
  toBase64Url,
  userIdFromPublicKey,
} from '@coedit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_BODY_BYTES } from '../src/http/routing.js';
import { RATE_LIMITS } from '../src/relayServer.js';
import { TEST_AUDIENCE } from './support/identity.js';
import { startRelay, stopRelays, type RunningRelay } from './support/relayFixture.js';

afterEach(stopRelays);

function post(
  relay: RunningRelay,
  path: string,
  body: unknown,
  token?: string,
  method = 'POST',
): Promise<Response> {
  return fetch(`${relay.baseUrl}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function challenge(relay: RunningRelay): Promise<string> {
  const response = await post(relay, '/v1/auth/challenge', undefined);
  const body = (await response.json()) as { challenge: string };
  return body.challenge;
}

interface RoomResponse {
  roomId: string;
  hostToken: string;
  invite: { inviteId: string; inviteToken: string; expiresAt: number | null };
}

async function createRoom(relay: RunningRelay, token: string): Promise<RoomResponse> {
  const response = await post(relay, '/v1/rooms', undefined, token);
  expect(response.status).toBe(201);
  return (await response.json()) as RoomResponse;
}

describe('health and routing', () => {
  it('reports health with the protocol version and ignores query strings', async () => {
    const relay = await startRelay();
    const response = await fetch(`${relay.baseUrl}/v1/health?probe=1`);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'ok', protocolVersion: PROTOCOL_VERSION });
  });

  it('answers unknown paths with 404 and wrong methods with 405', async () => {
    const relay = await startRelay();
    const missing = await fetch(`${relay.baseUrl}/v1/unknown`);
    const wrong = await fetch(`${relay.baseUrl}/v1/health`, { method: 'POST' });

    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not_found' });
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('GET');
  });
});

describe('device authentication', () => {
  it('issues a session token for a signed challenge, bound to the device key', async () => {
    const relay = await startRelay();
    const keys = generateDeviceKeyPair();
    const text = await challenge(relay);
    const response = await post(relay, '/v1/auth', {
      publicKey: toBase64Url(keys.publicKey),
      challenge: text,
      signature: toBase64Url(signChallenge(keys.secretKey, TEST_AUDIENCE, text)),
      name: 'Ada',
    });
    const body = (await response.json()) as { userId: string; token: string };

    expect(response.status).toBe(200);
    expect(body.userId).toBe(userIdFromPublicKey(keys.publicKey));
    expect(relay.relay.auth.identify(body.token)).toEqual({
      userId: body.userId,
      profile: { name: 'Ada', github: null },
      claims: { github: null, orgs: [], emailDomains: [], sso: null },
    });
  });

  it('refuses a replayed challenge', async () => {
    const relay = await startRelay();
    const keys = generateDeviceKeyPair();
    const text = await challenge(relay);
    const request = {
      publicKey: toBase64Url(keys.publicKey),
      challenge: text,
      signature: toBase64Url(signChallenge(keys.secretKey, TEST_AUDIENCE, text)),
      name: 'Ada',
    };
    expect((await post(relay, '/v1/auth', request)).status).toBe(200);
    const replay = await post(relay, '/v1/auth', request);

    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: 'invalid_challenge' });
  });

  it.each([
    ['another key', 'invalid_signature'],
    ['a made up challenge', 'invalid_challenge'],
    ['a short key', 'invalid_key'],
  ])('refuses a signature with %s', async (label, error) => {
    const relay = await startRelay();
    const keys = generateDeviceKeyPair();
    const other = generateDeviceKeyPair();
    const text = label === 'a made up challenge' ? 'made.up' : await challenge(relay);
    const publicKey = label === 'a short key' ? keys.publicKey.subarray(1) : keys.publicKey;
    const signer = label === 'another key' ? other.secretKey : keys.secretKey;
    const response = await post(relay, '/v1/auth', {
      publicKey: toBase64Url(publicKey),
      challenge: text,
      signature: toBase64Url(signChallenge(signer, TEST_AUDIENCE, text)),
      name: 'Ada',
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error });
  });

  it.each([
    ['a missing name', { publicKey: 'a', challenge: 'b', signature: 'c' }],
    ['an extra field', { publicKey: 'a', challenge: 'b', signature: 'c', name: 'A', admin: true }],
  ])('rejects a request with %s', async (_label, body) => {
    const relay = await startRelay();

    expect((await post(relay, '/v1/auth', body)).status).toBe(400);
  });

  it('rejects bodies that are not JSON, too large or of the wrong type', async () => {
    const relay = await startRelay();
    const invalid = await fetch(`${relay.baseUrl}/v1/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    const large = await post(relay, '/v1/auth', { name: 'x'.repeat(MAX_BODY_BYTES) });
    const text = await fetch(`${relay.baseUrl}/v1/auth`, { method: 'POST', body: 'hello' });

    expect(invalid.status).toBe(400);
    expect(large.status).toBe(413);
    expect(text.status).toBe(415);
  });

  it('rate limits authentication per address', async () => {
    const relay = await startRelay();
    const statuses: number[] = [];
    for (let attempt = 0; attempt <= RATE_LIMITS.auth.capacity; attempt += 1) {
      statuses.push((await post(relay, '/v1/auth/challenge', undefined)).status);
    }

    expect(statuses.slice(0, -1).every((status) => status === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe('GitHub linking', () => {
  const account = { login: 'ada-l', avatarUrl: 'https://avatars.example.com/u/1' };

  async function signInWithGitHub(relay: RunningRelay, githubToken: string): Promise<Response> {
    const keys = generateDeviceKeyPair();
    const text = await challenge(relay);
    return post(relay, '/v1/auth', {
      publicKey: toBase64Url(keys.publicKey),
      challenge: text,
      signature: toBase64Url(signChallenge(keys.secretKey, TEST_AUDIENCE, text)),
      name: 'Ada',
      githubToken,
    });
  }

  it('adds the verified GitHub account to the session profile', async () => {
    const relay = await startRelay(
      {},
      {
        verifyGitHub: (token) =>
          Promise.resolve(
            token === 'good' ? { account, emailDomains: ['example.com'], orgs: ['acme'] } : null,
          ),
      },
    );
    const response = await signInWithGitHub(relay, 'good');
    const body = (await response.json()) as { token: string };

    expect(response.status).toBe(200);
    expect(relay.relay.auth.identify(body.token)?.profile).toEqual({
      name: 'Ada',
      github: account,
    });
    expect(relay.logLines.join('\n')).not.toContain('good');
  });

  it('refuses a GitHub token that does not verify', async () => {
    const relay = await startRelay({}, { verifyGitHub: () => Promise.resolve(null) });
    const response = await signInWithGitHub(relay, 'bad');

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_github_token' });
  });
});

describe('rooms and invites', () => {
  it('needs a session token to create a room', async () => {
    const relay = await startRelay();
    const anonymous = await post(relay, '/v1/rooms', undefined);
    const forged = await post(relay, '/v1/rooms', undefined, 'forged.token');

    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('www-authenticate')).toBe('Bearer');
    expect(forged.status).toBe(401);
  });

  it('creates a room with a host token and a first invite', async () => {
    const relay = await startRelay();
    const host = relay.user('Host');
    const room = await createRoom(relay, host.token);

    expect(relay.relay.directory.checkHost(room.roomId, host.userId)).toBe('ok');
    expect(relay.relay.directory.isHostToken(room.roomId, host.userId, room.hostToken)).toBe(true);
    expect(relay.relay.directory.isValidInvite(room.roomId, room.invite.inviteToken)).toBe(true);
    expect(room.invite.expiresAt).toBeGreaterThan(Date.now());
  });

  it('lets only the host create and revoke invites', async () => {
    const relay = await startRelay();
    const host = relay.user('Host');
    const guest = relay.user('Guest');
    const room = await createRoom(relay, host.token);
    const path = `/v1/rooms/${room.roomId}/invites`;

    expect((await post(relay, path, { ttlSeconds: 60 }, guest.token)).status).toBe(403);
    const created = await post(relay, path, { ttlSeconds: null }, host.token);
    const invite = (await created.json()) as { inviteId: string; inviteToken: string };
    expect(created.status).toBe(201);
    expect(relay.relay.directory.isValidInvite(room.roomId, invite.inviteToken)).toBe(true);

    const revokePath = `${path}/${invite.inviteId}`;
    expect((await post(relay, revokePath, undefined, guest.token, 'DELETE')).status).toBe(403);
    expect((await post(relay, revokePath, undefined, host.token, 'DELETE')).status).toBe(204);
    expect((await post(relay, revokePath, undefined, host.token, 'DELETE')).status).toBe(404);
    expect(relay.relay.directory.isValidInvite(room.roomId, invite.inviteToken)).toBe(false);
  });

  it('rejects invalid invite lifetimes and unknown rooms', async () => {
    const relay = await startRelay();
    const host = relay.user('Host');
    const room = await createRoom(relay, host.token);

    expect(
      (await post(relay, `/v1/rooms/${room.roomId}/invites`, { ttlSeconds: -1 }, host.token))
        .status,
    ).toBe(400);
    expect(
      (await post(relay, '/v1/rooms/nope/invites', { ttlSeconds: 5 }, host.token)).status,
    ).toBe(404);
  });

  it('lets only the host delete a room', async () => {
    const relay = await startRelay();
    const host = relay.user('Host');
    const room = await createRoom(relay, host.token);
    const path = `/v1/rooms/${room.roomId}`;

    expect((await post(relay, path, undefined, relay.user('Guest').token, 'DELETE')).status).toBe(
      403,
    );
    expect((await post(relay, path, undefined, host.token, 'DELETE')).status).toBe(204);
    expect(relay.relay.directory.has(room.roomId)).toBe(false);
  });

  it('rate limits room creation per user', async () => {
    const relay = await startRelay();
    const host = relay.user('Host');
    for (let index = 0; index < RATE_LIMITS.rooms.capacity; index += 1) {
      await createRoom(relay, host.token);
    }

    expect((await post(relay, '/v1/rooms', undefined, host.token)).status).toBe(429);
  });

  it('refuses new rooms when the server is full', async () => {
    const relay = await startRelay({ maxRooms: 1 });
    await createRoom(relay, relay.user('One').token);

    expect((await post(relay, '/v1/rooms', undefined, relay.user('Two').token)).status).toBe(503);
  });
});

describe('invite landing page', () => {
  it('serves a locked down page that hands the link to VS Code', async () => {
    const relay = await startRelay();
    const response = await fetch(`${relay.baseUrl}/j/room123?i=invite`);
    const html = await response.text();
    const policy = response.headers.get('content-security-policy') ?? '';

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(policy).toContain("default-src 'none'");
    expect(policy).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/);
    expect(policy).not.toContain('unsafe-inline');
    expect(html).toContain('vscode://');
    expect(html).toContain('coedit.coedit');
    expect(html).toContain('history.replaceState');
    expect(html).not.toMatch(/fetch\(|XMLHttpRequest|sendBeacon|<img|<link/);
  });

  it('uses a fresh nonce for every page', async () => {
    const relay = await startRelay();
    const first = await fetch(`${relay.baseUrl}/j/room`);
    const second = await fetch(`${relay.baseUrl}/j/room`);

    expect(first.headers.get('content-security-policy')).not.toBe(
      second.headers.get('content-security-policy'),
    );
  });

  it('refuses room ids that are not ids', async () => {
    const relay = await startRelay();

    expect((await fetch(`${relay.baseUrl}/j/${'x'.repeat(65)}`)).status).toBe(404);
  });
});

describe('keep-alive settings', () => {
  it('lets only the host switch keep-alive and stores the room while it is on', async () => {
    const relay = await startRelay({ dbPath: ':memory:' });
    const host = relay.user('Host');
    const room = await createRoom(relay, host.token);
    const path = `/v1/rooms/${room.roomId}`;

    expect(
      (await post(relay, path, { keepAlive: true }, relay.user('Guest').token, 'PATCH')).status,
    ).toBe(403);
    expect((await post(relay, path, { keepAlive: 'yes' }, host.token, 'PATCH')).status).toBe(400);
    expect(
      (await post(relay, '/v1/rooms/nope', { keepAlive: true }, host.token, 'PATCH')).status,
    ).toBe(404);

    const on = await post(relay, path, { keepAlive: true }, host.token, 'PATCH');
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ keepAlive: true });
    expect(relay.relay.directory.isKeepAlive(room.roomId)).toBe(true);

    expect((await post(relay, path, { keepAlive: false }, host.token, 'PATCH')).status).toBe(200);
    expect(relay.relay.directory.isKeepAlive(room.roomId)).toBe(false);
  });

  it('reports keep-alive as unavailable when the relay has no store', async () => {
    const relay = await startRelay();
    const host = relay.user('Host');
    const room = await createRoom(relay, host.token);
    const response = await post(
      relay,
      `/v1/rooms/${room.roomId}`,
      { keepAlive: true },
      host.token,
      'PATCH',
    );
    expect(response.status).toBe(501);
    expect(relay.relay.keepAlive).toBeNull();
  });

  it('brings keep-alive rooms back after a restart and deletes them with the room', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'coedit-relay-')), 'keep.sqlite');
    const serverSecret = new Uint8Array(32).fill(7);
    const first = await startRelay({ dbPath, serverSecret });
    const host = first.user('Host');
    const kept = await createRoom(first, host.token);
    const dropped = await createRoom(first, host.token);
    await post(first, `/v1/rooms/${kept.roomId}`, { keepAlive: true }, host.token, 'PATCH');
    await stopRelays();

    const second = await startRelay({ dbPath, serverSecret });
    expect(second.relay.directory.has(kept.roomId)).toBe(true);
    expect(second.relay.directory.has(dropped.roomId)).toBe(false);
    expect(second.relay.directory.isHostToken(kept.roomId, host.userId, kept.hostToken)).toBe(true);
    expect(second.logLines.some((line) => line.includes('"restored":1'))).toBe(true);

    expect(
      (await post(second, `/v1/rooms/${kept.roomId}`, undefined, host.token, 'DELETE')).status,
    ).toBe(204);
    await second.relay.keepAlive?.idle();
    await stopRelays();
    const third = await startRelay({ dbPath, serverSecret });
    expect(third.relay.directory.has(kept.roomId)).toBe(false);
  });
});
