import type { HttpFetch, HttpRequest } from '@coedit/core';
import { generateDeviceKeyPair, initCrypto, type RelayPolicyInfo } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  needsGitHub,
  needsSso,
  POLICY_CACHE_MS,
  RelaySessions,
  TOKEN_REFRESH_MARGIN_MS,
  type CredentialSource,
  type SsoRequest,
} from '../../src/net/relaySessions.js';
import { SignInRefusedError } from '../../src/net/signInText.js';

beforeAll(initCrypto);

function server(expiresIn: number, now: () => number) {
  let signIns = 0;
  let fail = false;
  const fetch = (url: string) => {
    if (fail) {
      return Promise.resolve({ status: 503, json: () => Promise.resolve({ error: 'down' }) });
    }
    if (url.endsWith('/v1/policy')) {
      return Promise.resolve({ status: 404, json: () => Promise.resolve({ error: 'not_found' }) });
    }
    if (url.endsWith('/challenge')) {
      return Promise.resolve({
        status: 200,
        json: () => Promise.resolve({ challenge: 'c', expiresAt: 0 }),
      });
    }
    signIns += 1;
    return Promise.resolve({
      status: 200,
      json: () =>
        Promise.resolve({
          token: `token-${String(signIns)}`,
          userId: 'user',
          expiresAt: now() + expiresIn,
        }),
    });
  };
  return {
    fetch,
    count: () => signIns,
    setFailing: (value: boolean) => {
      fail = value;
    },
  };
}

describe('RelaySessions', () => {
  it('reuses a session until it is about to expire', async () => {
    let now = 0;
    const fake = server(10 * 60_000, () => now);
    const keys = generateDeviceKeyPair();
    const sessions = new RelaySessions(
      () => Promise.resolve(keys),
      fake.fetch,
      () => now,
    );

    const first = await sessions.signIn('https://relay.example.com', 'Ada');
    const again = await sessions.signIn('https://relay.example.com', 'Ada');
    expect(again.session.token).toBe(first.session.token);
    now += 10 * 60_000 - TOKEN_REFRESH_MARGIN_MS;
    const renewed = await sessions.signIn('https://relay.example.com', 'Ada');

    expect(renewed.session.token).toBe('token-2');
    expect(fake.count()).toBe(2);
  });

  it('signs in again for another name or server, and after a failure', async () => {
    const fake = server(10 * 60_000, () => 0);
    const keys = generateDeviceKeyPair();
    const sessions = new RelaySessions(
      () => Promise.resolve(keys),
      fake.fetch,
      () => 0,
    );

    await sessions.signIn('https://relay.example.com', 'Ada');
    await sessions.signIn('https://relay.example.com', 'Grace');
    await sessions.signIn('https://other.example.com', 'Ada');
    expect(fake.count()).toBe(3);

    fake.setFailing(true);
    await expect(sessions.signIn('https://third.example.com', 'Ada')).rejects.toThrow();
    fake.setFailing(false);
    await sessions.signIn('https://third.example.com', 'Ada');
    expect(fake.count()).toBe(4);
  });
});

const ssoPolicy: RelayPolicyInfo = {
  signIn: 'sso',
  createRooms: 'github',
  sso: { name: 'Acme' },
  githubScopes: ['read:user', 'user:email'],
};

function policyServer(policy: RelayPolicyInfo, answers: readonly (readonly [number, unknown])[]) {
  const calls: { url: string; request: HttpRequest }[] = [];
  const queue = [...answers];
  const fetch: HttpFetch = (url, request) => {
    calls.push({ url, request });
    if (url.endsWith('/v1/policy')) {
      return Promise.resolve({ status: 200, json: () => Promise.resolve(policy) });
    }
    if (url.endsWith('/challenge')) {
      return Promise.resolve({
        status: 200,
        json: () => Promise.resolve({ challenge: 'c', expiresAt: 0 }),
      });
    }
    const [status, body] = queue.shift() ?? [200, { token: 't', userId: 'user', expiresAt: 9e12 }];
    return Promise.resolve({ status, json: () => Promise.resolve(body) });
  };
  return { fetch, calls };
}

function recordingCredentials(ssoTokens: readonly string[] = ['grant']) {
  const github: [readonly string[], boolean][] = [];
  const sso: SsoRequest[] = [];
  const forgotten: string[] = [];
  const tokens = [...ssoTokens];
  const source: CredentialSource = {
    github: (scopes, required) => {
      github.push([scopes, required]);
      return Promise.resolve(required ? 'gh' : undefined);
    },
    sso: (request) => {
      sso.push(request);
      return Promise.resolve(tokens.shift());
    },
    forgetSso: (serverUrl) => {
      forgotten.push(serverUrl);
      return Promise.resolve();
    },
  };
  return { source, github, sso, forgotten };
}

function bodies(calls: readonly { url: string; request: HttpRequest }[]): unknown[] {
  return calls
    .filter((call) => call.url.endsWith('/v1/auth'))
    .map((call) => JSON.parse(call.request.body ?? '{}') as unknown);
}

describe('RelaySessions with a relay policy', () => {
  it('asks for the credentials the relay needs and caches its policy', async () => {
    let now = 0;
    const relay = policyServer(ssoPolicy, []);
    const credentials = recordingCredentials(['grant', 'grant', 'grant']);
    const keys = generateDeviceKeyPair();
    const sessions = new RelaySessions(
      () => Promise.resolve(keys),
      relay.fetch,
      () => now,
      credentials.source,
    );

    await sessions.signIn('https://relay.example.com', 'Ada', 'host');
    await sessions.signIn('https://relay.example.com', 'Ada', 'join');
    expect(credentials.github).toEqual([
      [ssoPolicy.githubScopes, true],
      [ssoPolicy.githubScopes, false],
    ]);
    expect(credentials.sso.map((request) => [request.provider, request.interactive])).toEqual([
      ['Acme', true],
      ['Acme', true],
    ]);
    expect(credentials.sso[0]?.publicKey).toEqual(keys.publicKey);
    expect(bodies(relay.calls)).toMatchObject([
      { githubToken: 'gh', ssoToken: 'grant' },
      { ssoToken: 'grant' },
    ]);
    expect(relay.calls.filter((call) => call.url.endsWith('/v1/policy'))).toHaveLength(1);

    now += POLICY_CACHE_MS;
    await sessions.signIn('https://relay.example.com', 'Ada', 'join');
    expect(relay.calls.filter((call) => call.url.endsWith('/v1/policy'))).toHaveLength(2);
  });

  it('forgets a rejected organization sign-in and tries once more', async () => {
    const relay = policyServer(ssoPolicy, [
      [401, { error: 'invalid_sso_token' }],
      [200, { token: 'fresh', userId: 'user', expiresAt: 9e12 }],
    ]);
    const credentials = recordingCredentials(['stale', 'fresh-grant']);
    const sessions = new RelaySessions(
      () => Promise.resolve(generateDeviceKeyPair()),
      relay.fetch,
      () => 0,
      credentials.source,
    );

    const signedIn = await sessions.signIn('https://relay.example.com', 'Ada');
    expect(signedIn.session.token).toBe('fresh');
    expect(credentials.forgotten).toEqual(['https://relay.example.com']);
    expect(bodies(relay.calls)).toMatchObject([{ ssoToken: 'stale' }, { ssoToken: 'fresh-grant' }]);
  });

  it('explains a refusal in plain words', async () => {
    const relay = policyServer(ssoPolicy, [[403, { error: 'domain_not_allowed' }]]);
    const sessions = new RelaySessions(
      () => Promise.resolve(generateDeviceKeyPair()),
      relay.fetch,
      () => 0,
      recordingCredentials().source,
    );

    const failure = sessions.signIn('https://relay.example.com', 'Ada');
    await expect(failure).rejects.toBeInstanceOf(SignInRefusedError);
    await expect(failure).rejects.toThrow(/email domain is not one this CoEdit server allows/);
  });

  it('works out when GitHub or single sign-on is required', () => {
    const open: RelayPolicyInfo = {
      signIn: 'open',
      createRooms: 'anyone',
      sso: null,
      githubScopes: ['read:user', 'user:email'],
    };
    expect(needsGitHub(open, 'host')).toBe(false);
    expect(needsGitHub({ ...open, signIn: 'github' }, 'join')).toBe(true);
    expect(needsGitHub({ ...open, githubScopes: ['read:org'] }, 'join')).toBe(true);
    expect(needsGitHub({ ...open, createRooms: 'github' }, 'join')).toBe(false);
    expect(needsGitHub({ ...open, createRooms: 'github' }, 'host')).toBe(true);
    expect(needsSso({ ...open, signIn: 'sso' }, 'join')).toBe(false);
    expect(needsSso(ssoPolicy, 'join')).toBe(true);
    expect(needsSso({ ...ssoPolicy, signIn: 'open', createRooms: 'sso' }, 'join')).toBe(false);
    expect(needsSso({ ...ssoPolicy, signIn: 'open', createRooms: 'sso' }, 'host')).toBe(true);
  });
});
