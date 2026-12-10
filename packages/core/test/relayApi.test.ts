import {
  aiProviderAllowed,
  OPEN_AI_POLICY,
  fromBase64Url,
  generateDeviceKeyPair,
  initCrypto,
  toBase64Url,
  verifyChallenge,
} from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  decodeDeviceKeyPair,
  httpBaseUrl,
  OPEN_RELAY_POLICY,
  RelayApi,
  RelayApiError,
  type HttpRequest,
} from '../src/relayApi.js';

beforeAll(initCrypto);

interface Recorded {
  readonly url: string;
  readonly request: HttpRequest;
}

function fakeServer(responses: readonly (readonly [number, unknown])[]) {
  const calls: Recorded[] = [];
  const queue = [...responses];
  const api = new RelayApi('https://relay.example.com/', (url, request) => {
    calls.push({ url, request });
    const [status, body] = queue.shift() ?? [500, null];
    return Promise.resolve({
      status,
      json: () => (body === undefined ? Promise.reject(new Error('empty')) : Promise.resolve(body)),
    });
  });
  return { api, calls };
}

const room = {
  roomId: 'room',
  hostToken: 'host-token',
  invite: { inviteId: 'invite', inviteToken: 'invite-token', expiresAt: null },
};

describe('RelayApi', () => {
  it('authenticates by signing the server challenge', async () => {
    const { api, calls } = fakeServer([
      [200, { challenge: 'abc.def', expiresAt: 1 }],
      [200, { token: 'session', userId: 'user', expiresAt: 2 }],
    ]);
    const keys = generateDeviceKeyPair();

    expect(await api.authenticate(keys, 'Ada')).toEqual({
      token: 'session',
      userId: 'user',
      expiresAt: 2,
    });
    expect(calls.map((call) => call.url)).toEqual([
      'https://relay.example.com/v1/auth/challenge',
      'https://relay.example.com/v1/auth',
    ]);
    const body = JSON.parse(calls[1]?.request.body ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({
      publicKey: toBase64Url(keys.publicKey),
      challenge: 'abc.def',
      name: 'Ada',
    });
    expect(JSON.stringify(calls)).not.toContain(toBase64Url(keys.secretKey));
    const signature = fromBase64Url(String(body['signature']));
    expect(
      signature &&
        verifyChallenge(keys.publicKey, 'https://relay.example.com', 'abc.def', signature),
    ).toBe(true);
  });

  it('passes a GitHub token only when one is given', async () => {
    const { api, calls } = fakeServer([
      [200, { challenge: 'c', expiresAt: 1 }],
      [200, { token: 't', userId: 'user', expiresAt: 2 }],
    ]);
    await api.authenticate(generateDeviceKeyPair(), 'Ada', { githubToken: 'gh-token' });

    expect(JSON.parse(calls[1]?.request.body ?? '{}')).toMatchObject({ githubToken: 'gh-token' });
  });

  it('sends the session token for room calls', async () => {
    const { api, calls } = fakeServer([
      [201, room],
      [201, room.invite],
      [204, undefined],
      [204, undefined],
    ]);

    expect(await api.createRoom('session')).toEqual(room);
    expect(await api.createInvite('session', 'room', 60)).toEqual(room.invite);
    await api.revokeInvite('session', 'room', 'invite');
    await api.deleteRoom('session', 'room');
    expect(calls.map((call) => `${call.request.method} ${call.url}`)).toEqual([
      'POST https://relay.example.com/v1/rooms',
      'POST https://relay.example.com/v1/rooms/room/invites',
      'DELETE https://relay.example.com/v1/rooms/room/invites/invite',
      'DELETE https://relay.example.com/v1/rooms/room',
    ]);
    expect(calls.every((call) => call.request.headers['authorization'] === 'Bearer session')).toBe(
      true,
    );
  });

  it('turns error answers into RelayApiError with the server code', async () => {
    const { api } = fakeServer([[429, { error: 'rate_limited' }]]);

    await expect(api.createRoom('session')).rejects.toMatchObject({
      name: 'RelayApiError',
      status: 429,
      code: 'rate_limited',
    });
  });

  it('reads the relay policy and treats an older relay as open', async () => {
    const policy = {
      signIn: 'sso',
      createRooms: 'sso',
      sso: { name: 'Acme' },
      githubScopes: ['read:org'],
    };
    const { api, calls } = fakeServer([
      [200, policy],
      [404, { error: 'not_found' }],
      [503, { error: 'down' }],
    ]);

    expect(await api.policy()).toEqual(policy);
    expect(await api.policy()).toEqual(OPEN_RELAY_POLICY);
    await expect(api.policy()).rejects.toMatchObject({ status: 503 });
    expect(calls[0]?.url).toBe('https://relay.example.com/v1/policy');
  });

  it('reads the AI policy only when asked, and treats older relays as allowing AI', async () => {
    const base = { signIn: 'open', createRooms: 'anyone', sso: null, githubScopes: [] };
    const { api, calls } = fakeServer([
      [200, { ...base, ai: { mode: 'forbid', providers: [] } }],
      [200, { ...base, ai: { mode: 'allow', providers: ['local'] } }],
      [200, base],
      [404, { error: 'not_found' }],
      [503, { error: 'down' }],
    ]);
    expect(await api.aiPolicy()).toEqual({ mode: 'forbid', providers: [] });
    expect(await api.aiPolicy()).toEqual({ mode: 'allow', providers: ['local'] });
    expect(await api.aiPolicy()).toEqual(OPEN_AI_POLICY);
    expect(await api.aiPolicy()).toEqual(OPEN_AI_POLICY);
    await expect(api.aiPolicy()).rejects.toMatchObject({ status: 503 });
    expect(calls[0]?.url).toBe('https://relay.example.com/v1/policy?ai=1');
    expect(aiProviderAllowed({ mode: 'allow', providers: [] }, 'openai')).toBe(true);
    expect(aiProviderAllowed({ mode: 'allow', providers: ['local'] }, 'openai')).toBe(false);
    expect(aiProviderAllowed({ mode: 'forbid', providers: [] }, 'local')).toBe(false);
  });

  it('starts and follows a single sign-on flow with the public key only', async () => {
    const keys = generateDeviceKeyPair();
    const flow = {
      flowId: 'abcdefghijklmnop',
      url: 'https://relay.example.com/v1/sso/start/abcdefghijklmnop',
      expiresAt: 5,
    };
    const { api, calls } = fakeServer([
      [201, flow],
      [200, { status: 'pending' }],
      [200, { status: 'done', ssoToken: 'grant', expiresAt: 9 }],
    ]);

    expect(await api.beginSso(keys.publicKey)).toEqual(flow);
    expect(await api.ssoStatus(flow.flowId)).toEqual({ status: 'pending' });
    expect(await api.ssoStatus(flow.flowId)).toEqual({
      status: 'done',
      ssoToken: 'grant',
      expiresAt: 9,
    });
    expect(JSON.parse(calls[0]?.request.body ?? '{}')).toEqual({
      publicKey: toBase64Url(keys.publicKey),
    });
    expect(JSON.stringify(calls)).not.toContain(toBase64Url(keys.secretKey));
    expect(calls[1]?.url).toBe('https://relay.example.com/v1/sso/flows/abcdefghijklmnop');
  });

  it('sends the single sign-on grant with the sign-in', async () => {
    const { api, calls } = fakeServer([
      [200, { challenge: 'c', expiresAt: 1 }],
      [200, { token: 't', userId: 'user', expiresAt: 2 }],
    ]);
    await api.authenticate(generateDeviceKeyPair(), 'Ada', { ssoToken: 'grant' });

    expect(JSON.parse(calls[1]?.request.body ?? '{}')).toMatchObject({ ssoToken: 'grant' });
  });

  it('sets and clears who may join a room', async () => {
    const restriction = { githubLogins: ['ada'], emailDomains: ['example.com'] };
    const { api, calls } = fakeServer([
      [200, { restriction }],
      [200, { restriction: null }],
    ]);

    await api.setRestriction('session', 'room', restriction);
    await api.setRestriction('session', 'room', null);
    expect(calls.map((call) => [call.request.method, call.url, call.request.body])).toEqual([
      ['PATCH', 'https://relay.example.com/v1/rooms/room', JSON.stringify({ restriction })],
      ['PATCH', 'https://relay.example.com/v1/rooms/room', '{"restriction":null}'],
    ]);
  });

  it('rejects answers that do not match the expected shape', async () => {
    const { api } = fakeServer([
      [201, { roomId: 'bad id!' }],
      [500, 'oops'],
    ]);

    await expect(api.createRoom('session')).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(api.createRoom('session')).rejects.toBeInstanceOf(RelayApiError);
  });
});

describe('helpers', () => {
  it('trims trailing slashes from the server url', () => {
    expect(httpBaseUrl('https://relay.example.com///')).toBe('https://relay.example.com');
  });

  it('decodes stored device keys and refuses malformed ones', () => {
    const keys = generateDeviceKeyPair();
    const stored = {
      publicKey: toBase64Url(keys.publicKey),
      secretKey: toBase64Url(keys.secretKey),
    };

    expect(decodeDeviceKeyPair(stored)).toEqual(keys);
    expect(decodeDeviceKeyPair({ ...stored, publicKey: 'short' })).toBeNull();
    expect(decodeDeviceKeyPair({ ...stored, secretKey: '!' })).toBeNull();
  });
});
