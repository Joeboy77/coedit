import { isSecureEndpoint } from '../src/auth/secureUrl.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLOSE_CODES,
  generateDeviceKeyPair,
  signChallenge,
  toBase64Url,
  type DeviceKeyPair,
} from '@coedit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/audit.js';
import type { GitHubIdentity } from '../src/auth/github.js';
import type { OidcFetch } from '../src/auth/oidc.js';
import {
  createRoomDenial,
  domainOf,
  loadPolicy,
  OPEN_POLICY,
  policyInfo,
  policySchema,
  PolicyError,
  signInDenial,
} from '../src/policy.js';
import { RoomDirectory } from '../src/rooms/roomDirectory.js';
import { signIn, TEST_AUDIENCE } from './support/identity.js';
import { startRelay, stopRelays, type RunningRelay } from './support/relayFixture.js';
import { routerFixture } from './support/routerFixture.js';

afterEach(async () => {
  await stopRelays();
});

const ISSUER = 'https://id.example.com';
const AUDIT_TOKEN = 'a'.repeat(40);

function account(login: string, emailDomains: string[] = [], orgs: string[] = []): GitHubIdentity {
  return {
    account: { login, avatarUrl: 'https://avatars.example.com/u/1' },
    emailDomains,
    orgs,
  };
}

async function signInOver(
  relay: RunningRelay,
  options: { githubToken?: string; ssoToken?: string; keys?: DeviceKeyPair } = {},
): Promise<Response> {
  const keys = options.keys ?? generateDeviceKeyPair();
  const challenge = (await (
    await fetch(`${relay.baseUrl}/v1/auth/challenge`, { method: 'POST' })
  ).json()) as { challenge: string };
  return fetch(`${relay.baseUrl}/v1/auth`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      publicKey: toBase64Url(keys.publicKey),
      challenge: challenge.challenge,
      signature: toBase64Url(signChallenge(keys.secretKey, TEST_AUDIENCE, challenge.challenge)),
      name: 'Ada',
      ...(options.githubToken === undefined ? {} : { githubToken: options.githubToken }),
      ...(options.ssoToken === undefined ? {} : { ssoToken: options.ssoToken }),
    }),
  });
}

function call(
  relay: RunningRelay,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<Response> {
  return fetch(`${relay.baseUrl}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
}

describe('the relay policy file', () => {
  it('is open by default and reads a valid file', async () => {
    expect(await loadPolicy(undefined)).toEqual(OPEN_POLICY);
    const dir = mkdtempSync(join(tmpdir(), 'coedit-policy-'));
    const path = join(dir, 'policy.json');
    writeFileSync(
      path,
      JSON.stringify({
        signIn: 'sso',
        allowedEmailDomains: ['Example.COM'],
        allowedGitHubOrgs: ['Acme'],
        sso: { issuer: ISSUER, clientId: 'coedit', name: 'Acme SSO' },
        audit: { path: join(dir, 'audit.jsonl') },
        keepAlive: false,
        maxParticipants: 10,
      }),
    );
    const policy = await loadPolicy(path);
    expect(policy.allowedEmailDomains).toEqual(['example.com']);
    expect(policy.allowedGitHubOrgs).toEqual(['acme']);
    expect(policy.audit?.retentionDays).toBe(90);
    expect(policy.sso?.scopes).toEqual(['openid', 'email', 'profile']);
    expect(policyInfo(policy)).toEqual({
      signIn: 'sso',
      createRooms: 'anyone',
      sso: { name: 'Acme SSO' },
      githubScopes: ['read:user', 'user:email', 'read:org'],
    });
    expect(policy.ai).toEqual({ mode: 'allow', providers: [] });
    expect(
      policySchema.parse({ ai: { mode: 'forbid', providers: ['local', 'local', 'anthropic'] } }).ai,
    ).toEqual({ mode: 'forbid', providers: ['local', 'anthropic'] });
    expect(policySchema.safeParse({ ai: { mode: 'require' } }).success).toBe(false);
    expect(policySchema.safeParse({ ai: { providers: ['skynet'] } }).success).toBe(false);
  });

  it('refuses unreadable, malformed and inconsistent files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coedit-policy-'));
    await expect(loadPolicy(join(dir, 'missing.json'))).rejects.toThrow(PolicyError);
    writeFileSync(join(dir, 'bad.json'), '{ not json');
    await expect(loadPolicy(join(dir, 'bad.json'))).rejects.toThrow('Could not read');
    writeFileSync(join(dir, 'sso.json'), JSON.stringify({ signIn: 'sso' }));
    await expect(loadPolicy(join(dir, 'sso.json'))).rejects.toThrow('needs an "sso" section');
    writeFileSync(join(dir, 'extra.json'), JSON.stringify({ signin: 'open' }));
    await expect(loadPolicy(join(dir, 'extra.json'))).rejects.toThrow('Invalid policy file');
  });
});

describe('single sign-on addresses', () => {
  it('accepts only https, or plain http on this computer', () => {
    expect(isSecureEndpoint('https://id.example.com/token')).toBe(true);
    expect(isSecureEndpoint('http://127.0.0.1:9000/token')).toBe(true);
    expect(isSecureEndpoint('http://localhost/token')).toBe(true);
    expect(isSecureEndpoint('http://id.example.com/token')).toBe(false);
    expect(isSecureEndpoint('ftp://id.example.com')).toBe(false);
    expect(isSecureEndpoint('not a url')).toBe(false);
    expect(() =>
      policySchema.parse({
        signIn: 'sso',
        sso: { issuer: 'http://id.example.com', clientId: 'c' },
      }),
    ).toThrow(/https/);
  });
});

describe('policy decisions', () => {
  const claims = { github: null, orgs: [], emailDomains: [], sso: null };

  it('asks for GitHub, SSO, organisations and domains as configured', () => {
    expect(signInDenial(OPEN_POLICY, claims)).toBeNull();
    expect(signInDenial(policySchema.parse({ signIn: 'github' }), claims)).toBe('github_required');
    const sso = policySchema.parse({ signIn: 'sso', sso: { issuer: ISSUER, clientId: 'c' } });
    expect(signInDenial(sso, claims)).toBe('sso_required');
    expect(signInDenial(sso, { ...claims, sso: { issuer: ISSUER, subject: 's' } })).toBeNull();
    const orgs = policySchema.parse({ allowedGitHubOrgs: ['acme'] });
    expect(signInDenial(orgs, claims)).toBe('github_required');
    expect(signInDenial(orgs, { ...claims, github: 'ada', orgs: ['other'] })).toBe(
      'org_not_allowed',
    );
    expect(signInDenial(orgs, { ...claims, github: 'ada', orgs: ['acme'] })).toBeNull();
    const domains = policySchema.parse({ allowedEmailDomains: ['example.com'] });
    expect(signInDenial(domains, claims)).toBe('domain_not_allowed');
    expect(signInDenial(domains, { ...claims, emailDomains: ['example.com'] })).toBeNull();
    expect(createRoomDenial(policySchema.parse({ createRooms: 'github' }), claims)).toBe(
      'github_required',
    );
    expect(createRoomDenial(OPEN_POLICY, claims)).toBeNull();
    expect(policyInfo(OPEN_POLICY).githubScopes).toEqual(['read:user', 'user:email']);
  });

  it('reads email domains', () => {
    expect(domainOf('Ada@Example.com')).toBe('example.com');
    expect(domainOf('nobody')).toBeNull();
    expect(domainOf('a@localhost')).toBeNull();
  });
});

describe('sign-in and room policy over HTTP', () => {
  it('publishes the policy and refuses people it does not admit', async () => {
    const relay = await startRelay(
      { policy: policySchema.parse({ allowedGitHubOrgs: ['acme'], createRooms: 'github' }) },
      {
        verifyGitHub: (token) =>
          Promise.resolve(
            token === 'member'
              ? account('ada', ['example.com'], ['acme'])
              : token === 'outsider'
                ? account('eve', [], ['other'])
                : null,
          ),
      },
    );
    expect(await (await call(relay, 'GET', '/v1/policy')).json()).toEqual({
      signIn: 'open',
      createRooms: 'github',
      sso: null,
      githubScopes: ['read:user', 'user:email', 'read:org'],
    });
    expect(await (await call(relay, 'GET', '/v1/policy?ai=1')).json()).toEqual({
      signIn: 'open',
      createRooms: 'github',
      sso: null,
      githubScopes: ['read:user', 'user:email', 'read:org'],
      ai: { mode: 'allow', providers: [] },
    });
    const anonymous = await signInOver(relay);
    expect(anonymous.status).toBe(403);
    expect(await anonymous.json()).toEqual({ error: 'github_required' });
    const outsider = await signInOver(relay, { githubToken: 'outsider' });
    expect(await outsider.json()).toEqual({ error: 'org_not_allowed' });
    const member = await signInOver(relay, { githubToken: 'member' });
    expect(member.status).toBe(200);
    const session = (await member.json()) as Record<string, unknown>;
    expect(Object.keys(session).sort()).toEqual(['expiresAt', 'token', 'userId']);
    expect(relay.relay.auth.identify(String(session['token']))?.claims).toEqual({
      github: 'ada',
      orgs: ['acme'],
      emailDomains: ['example.com'],
      sso: null,
    });
    const created = await call(relay, 'POST', '/v1/rooms', String(session['token']));
    expect(created.status).toBe(201);
  });

  it('only lets GitHub users create rooms when asked to, and can turn keep-alive off', async () => {
    const relay = await startRelay(
      {
        policy: policySchema.parse({ createRooms: 'github', keepAlive: false }),
        dbPath: ':memory:',
      },
      { verifyGitHub: () => Promise.resolve(account('ada')) },
    );
    const plain = (await (await signInOver(relay)).json()) as { token: string };
    const refused = await call(relay, 'POST', '/v1/rooms', plain.token);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'github_required' });
    const linked = (await (await signInOver(relay, { githubToken: 'x' })).json()) as {
      token: string;
    };
    const room = (await (await call(relay, 'POST', '/v1/rooms', linked.token)).json()) as {
      roomId: string;
    };
    const keep = await call(relay, 'PATCH', `/v1/rooms/${room.roomId}`, linked.token, {
      keepAlive: true,
    });
    expect(keep.status).toBe(501);
    const restrict = await call(relay, 'PATCH', `/v1/rooms/${room.roomId}`, linked.token, {
      restriction: { githubLogins: ['Kofi'], emailDomains: ['example.com'] },
    });
    expect(await restrict.json()).toEqual({
      restriction: { githubLogins: ['kofi'], emailDomains: ['example.com'] },
    });
    expect(relay.relay.directory.restrictionOf(room.roomId)).toEqual({
      githubLogins: ['kofi'],
      emailDomains: ['example.com'],
    });
    const cleared = await call(relay, 'PATCH', `/v1/rooms/${room.roomId}`, linked.token, {
      restriction: null,
    });
    expect(cleared.status).toBe(200);
    expect(relay.relay.directory.restrictionOf(room.roomId)).toBeNull();
    const empty = await call(relay, 'PATCH', `/v1/rooms/${room.roomId}`, linked.token, {
      restriction: { githubLogins: [], emailDomains: [] },
    });
    expect(empty.status).toBe(400);
    const nothing = await call(relay, 'PATCH', `/v1/rooms/${room.roomId}`, linked.token, {});
    expect(nothing.status).toBe(400);
  });
});

function idToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part(claims)}.signature`;
}

function fakeProvider(claims: (nonce: string) => Record<string, unknown>) {
  const tokenRequests: URLSearchParams[] = [];
  let nonce = '';
  const fetcher: OidcFetch = (url, init) => {
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Promise.resolve({
        status: 200,
        json: () =>
          Promise.resolve({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/authorize`,
            token_endpoint: `${ISSUER}/token`,
          }),
      });
    }
    if (url === `${ISSUER}/token` && init.method === 'POST') {
      tokenRequests.push(new URLSearchParams(init.body));
      return Promise.resolve({
        status: 200,
        json: () => Promise.resolve({ id_token: idToken(claims(nonce)) }),
      });
    }
    return Promise.resolve({ status: 404, json: () => Promise.resolve({}) });
  };
  return {
    fetcher,
    tokenRequests,
    setNonce: (value: string) => {
      nonce = value;
    },
  };
}

async function ssoRelay(claims: (nonce: string) => Record<string, unknown>) {
  const provider = fakeProvider(claims);
  const relay = await startRelay(
    {
      policy: policySchema.parse({
        signIn: 'sso',
        allowedEmailDomains: ['example.com'],
        sso: { issuer: ISSUER, clientId: 'coedit', name: 'Example SSO' },
      }),
      ssoClientSecret: 'client-secret',
    },
    { oidcFetch: provider.fetcher },
  );
  const begin = async (keys: DeviceKeyPair) => {
    const flow = (await (
      await call(relay, 'POST', '/v1/sso/begin', undefined, {
        publicKey: toBase64Url(keys.publicKey),
      })
    ).json()) as { flowId: string; url: string };
    const start = await call(relay, 'GET', new URL(flow.url).pathname);
    expect(start.status).toBe(302);
    const location = new URL(start.headers.get('location') ?? '');
    provider.setNonce(location.searchParams.get('nonce') ?? '');
    return { flow, location };
  };
  return { relay, provider, begin };
}

describe('single sign-on', () => {
  it('signs a device in through the company identity provider', async () => {
    const { relay, provider, begin } = await ssoRelay((nonce) => ({
      iss: ISSUER,
      sub: 'employee-7',
      aud: ['coedit'],
      exp: Math.floor(Date.now() / 1_000) + 600,
      nonce,
      email: 'ada@example.com',
      email_verified: true,
    }));
    const refused = await signInOver(relay);
    expect(await refused.json()).toEqual({ error: 'sso_required' });
    const keys = generateDeviceKeyPair();
    const { flow, location } = await begin(keys);
    expect(`${location.origin}${location.pathname}`).toBe(`${ISSUER}/authorize`);
    expect(location.searchParams.get('client_id')).toBe('coedit');
    expect(location.searchParams.get('redirect_uri')).toBe(
      'https://relay.example.com/v1/sso/callback',
    );
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(await (await call(relay, 'GET', `/v1/sso/flows/${flow.flowId}`)).json()).toEqual({
      status: 'pending',
    });
    const callback = await call(
      relay,
      'GET',
      `/v1/sso/callback?code=auth-code&state=${encodeURIComponent(location.searchParams.get('state') ?? '')}`,
    );
    expect(callback.status).toBe(200);
    expect(await callback.text()).toContain('You signed in with Example SSO');
    const sent = provider.tokenRequests[0];
    expect(sent?.get('client_secret')).toBe('client-secret');
    expect(sent?.get('code')).toBe('auth-code');
    expect(
      createHash('sha256')
        .update(sent?.get('code_verifier') ?? '')
        .digest('base64url'),
    ).toBe(location.searchParams.get('code_challenge'));

    const done = (await (await call(relay, 'GET', `/v1/sso/flows/${flow.flowId}`)).json()) as {
      status: string;
      ssoToken: string;
    };
    expect(done.status).toBe('done');
    expect((await call(relay, 'GET', `/v1/sso/flows/${flow.flowId}`)).status).toBe(404);
    const session = (await (await signInOver(relay, { ssoToken: done.ssoToken, keys })).json()) as {
      token: string;
    };
    expect(relay.relay.auth.identify(session.token)?.claims).toEqual({
      github: null,
      orgs: [],
      emailDomains: ['example.com'],
      sso: { issuer: ISSUER, subject: 'employee-7' },
    });
    const stolen = await signInOver(relay, { ssoToken: done.ssoToken });
    expect(await stolen.json()).toEqual({ error: 'invalid_sso_token' });
  });

  it('refuses a wrong nonce, an unverified email domain and a denied consent', async () => {
    let claims: (nonce: string) => Record<string, unknown> = () => ({
      iss: ISSUER,
      sub: 'x',
      aud: 'coedit',
      exp: Math.floor(Date.now() / 1_000) + 600,
      nonce: 'not-the-nonce',
    });
    const { relay, begin } = await ssoRelay((nonce) => claims(nonce));
    const first = await begin(generateDeviceKeyPair());
    const failed = await call(
      relay,
      'GET',
      `/v1/sso/callback?code=c&state=${encodeURIComponent(first.location.searchParams.get('state') ?? '')}`,
    );
    expect(failed.status).toBe(400);
    expect(await (await call(relay, 'GET', `/v1/sso/flows/${first.flow.flowId}`)).json()).toEqual({
      status: 'failed',
      error: 'invalid_id_token',
    });

    claims = (nonce) => ({
      iss: ISSUER,
      sub: 'contractor',
      aud: 'coedit',
      exp: Math.floor(Date.now() / 1_000) + 600,
      nonce,
      email: 'eve@example.com',
      email_verified: false,
    });
    const keys = generateDeviceKeyPair();
    const second = await begin(keys);
    await call(
      relay,
      'GET',
      `/v1/sso/callback?code=c&state=${encodeURIComponent(second.location.searchParams.get('state') ?? '')}`,
    );
    const grant = (await (
      await call(relay, 'GET', `/v1/sso/flows/${second.flow.flowId}`)
    ).json()) as {
      ssoToken: string;
    };
    const denied = await signInOver(relay, { ssoToken: grant.ssoToken, keys });
    expect(await denied.json()).toEqual({ error: 'domain_not_allowed' });

    const third = await begin(generateDeviceKeyPair());
    const cancelled = await call(
      relay,
      'GET',
      `/v1/sso/callback?error=access_denied&state=${encodeURIComponent(third.location.searchParams.get('state') ?? '')}`,
    );
    expect(cancelled.status).toBe(400);
    expect(await (await call(relay, 'GET', `/v1/sso/flows/${third.flow.flowId}`)).json()).toEqual({
      status: 'failed',
      error: 'access_denied',
    });
    expect((await call(relay, 'GET', '/v1/sso/start/unknown-flow-id-123')).status).toBe(400);
  });

  it('is unavailable when the policy has no SSO', async () => {
    const relay = await startRelay();
    const begin = await call(relay, 'POST', '/v1/sso/begin', undefined, { publicKey: 'x' });
    expect(begin.status).toBe(404);
    expect(await begin.json()).toEqual({ error: 'sso_unavailable' });
  });
});

describe('room restrictions', () => {
  it('turns away anyone the host has not listed before the host is asked', async () => {
    const fixture = await routerFixture();
    const { room, client: host } = fixture.host();
    fixture.directory.setRestriction(room.roomId, {
      githubLogins: ['ama'],
      emailDomains: ['example.com'],
    });
    const listed = signIn(
      fixture.auth,
      'Ama',
      generateDeviceKeyPair(),
      TEST_AUDIENCE,
      account('Ama'),
    );
    const colleague = signIn(
      fixture.auth,
      'Kofi',
      generateDeviceKeyPair(),
      TEST_AUDIENCE,
      account('kofi', ['example.com']),
    );
    const stranger = signIn(
      fixture.auth,
      'Eve',
      generateDeviceKeyPair(),
      TEST_AUDIENCE,
      account('eve'),
    );
    const anonymous = fixture.user('Yaw');
    host.peer.clear();
    expect(fixture.invite(room, listed).peer.closed).toBeNull();
    expect(fixture.invite(room, colleague).peer.closed).toBeNull();
    expect(fixture.invite(room, stranger).peer.closed?.code).toBe(CLOSE_CODES.notAllowed);
    expect(fixture.invite(room, anonymous).peer.closed?.code).toBe(CLOSE_CODES.notAllowed);
    expect(host.peer.types().filter((type) => type === 'join-request')).toHaveLength(2);
  });

  it('keeps a restriction when a kept room is saved and restored', () => {
    const directory = new RoomDirectory({ maxRooms: 10, idleRoomMs: 1_000 });
    const room = directory.create('host');
    expect(room).not.toBeNull();
    const roomId = room?.roomId ?? '';
    expect(directory.setRestriction('missing', null)).toBe(false);
    directory.setRestriction(roomId, { githubLogins: [], emailDomains: ['example.com'] });
    const saved = directory.save(roomId);
    expect(saved).not.toBeNull();
    const restored = new RoomDirectory({ maxRooms: 10, idleRoomMs: 1_000 });
    expect(saved === null ? false : restored.restore(saved)).toBe(true);
    expect(restored.restrictionOf(roomId)).toEqual({
      githubLogins: [],
      emailDomains: ['example.com'],
    });
    const legacy = new RoomDirectory({ maxRooms: 10, idleRoomMs: 1_000 });
    const state = JSON.parse(saved?.state ?? '{}') as Record<string, unknown>;
    delete state['restriction'];
    expect(legacy.restore({ roomId, hostUserId: 'host', state: JSON.stringify(state) })).toBe(true);
    expect(legacy.restrictionOf(roomId)).toBeNull();
  });
});

describe('the audit log', () => {
  it('records room and membership events without content and exports them to the operator', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coedit-audit-'));
    const path = join(dir, 'logs', 'audit.jsonl');
    const relay = await startRelay(
      { policy: policySchema.parse({ audit: { path } }), auditExportToken: AUDIT_TOKEN },
      { verifyGitHub: () => Promise.resolve(account('Ada')) },
    );
    const session = (await (await signInOver(relay, { githubToken: 'x' })).json()) as {
      token: string;
    };
    const room = (await (await call(relay, 'POST', '/v1/rooms', session.token)).json()) as {
      roomId: string;
    };
    await call(relay, 'PATCH', `/v1/rooms/${room.roomId}`, session.token, {
      restriction: { githubLogins: ['kofi'], emailDomains: [] },
    });
    await call(relay, 'DELETE', `/v1/rooms/${room.roomId}`, session.token);
    expect((await call(relay, 'GET', '/v1/audit')).status).toBe(401);
    expect((await call(relay, 'GET', '/v1/audit', 'b'.repeat(40))).status).toBe(401);
    expect((await call(relay, 'GET', '/v1/audit?since=yesterday', AUDIT_TOKEN)).status).toBe(400);
    const exported = await call(relay, 'GET', '/v1/audit', AUDIT_TOKEN);
    expect(exported.headers.get('content-type')).toContain('application/x-ndjson');
    const lines = (await exported.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, string>);
    expect(lines.map((line) => line['event'])).toEqual([
      'room_created',
      'room_restricted',
      'room_deleted',
    ]);
    expect(lines[0]).toMatchObject({ roomId: room.roomId, github: 'ada' });
    expect(lines[1]?.['reason']).toBe('1 accounts, 0 domains');
    const future = new Date(Date.now() + 60_000).toISOString();
    expect(await (await call(relay, 'GET', `/v1/audit?since=${future}`, AUDIT_TOKEN)).text()).toBe(
      '',
    );
    const file = readFileSync(path, 'utf8');
    expect(file).not.toContain('Ada');
    expect(file).not.toContain('kofi');
    expect(file).not.toContain(session.token);
  });

  it('is not served without an export token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coedit-audit-'));
    const relay = await startRelay({
      policy: policySchema.parse({ audit: { path: join(dir, 'audit.jsonl') } }),
    });
    expect((await call(relay, 'GET', '/v1/audit', AUDIT_TOKEN)).status).toBe(404);
  });

  it('drops entries older than the retention period', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coedit-audit-'));
    const path = join(dir, 'audit.jsonl');
    let now = Date.parse('2026-01-01T00:00:00Z');
    const log = new AuditLog(
      path,
      30,
      () => undefined,
      () => now,
    );
    log.record({ event: 'room_created', roomId: 'old' });
    now += 40 * 24 * 60 * 60_000;
    log.record({
      event: 'join_approved',
      roomId: 'new',
      userId: 'u1',
      claims: { github: 'ada', orgs: [], emailDomains: [], sso: { issuer: ISSUER, subject: 's1' } },
      reason: 'editor',
    });
    await log.prune();
    await log.prune();
    const entries = await log.entries();
    expect(entries).toEqual([
      {
        at: '2026-02-10T00:00:00.000Z',
        event: 'join_approved',
        roomId: 'new',
        userId: 'u1',
        github: 'ada',
        sso: `${ISSUER}#s1`,
        reason: 'editor',
      },
    ]);
    writeFileSync(path, `${readFileSync(path, 'utf8')}not json\n{"event":"nope"}\n\n`);
    expect(await log.entries()).toHaveLength(1);
    const missing = new AuditLog(join(dir, 'none', 'x.jsonl'), 30);
    expect(await missing.entries()).toEqual([]);
  });
});
