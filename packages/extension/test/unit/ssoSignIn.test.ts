import { RelayApi, type HttpFetch } from '@coedit/core';
import { generateDeviceKeyPair, initCrypto } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  SSO_POLL_MS,
  SSO_REUSE_MARGIN_MS,
  SsoSignIn,
  ssoSecretKey,
  type SsoPrompt,
} from '../../src/identity/ssoSignIn.js';

beforeAll(initCrypto);

const SERVER = 'https://relay.example.com';
const FLOW_ID = 'abcdefghijklmnop';

function memorySecrets() {
  const values = new Map<string, string>();
  return {
    values,
    get: (key: string) => Promise.resolve(values.get(key)),
    store: (key: string, value: string) => {
      values.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string) => {
      values.delete(key);
      return Promise.resolve();
    },
  };
}

function provider(statuses: readonly unknown[]) {
  const urls: string[] = [];
  const queue = [...statuses];
  const fetch: HttpFetch = (url) => {
    urls.push(url);
    if (url.endsWith('/v1/sso/begin')) {
      return Promise.resolve({
        status: 201,
        json: () =>
          Promise.resolve({
            flowId: FLOW_ID,
            url: `${SERVER}/v1/sso/start/${FLOW_ID}`,
            expiresAt: 60_000,
          }),
      });
    }
    const next = queue.shift() ?? { status: 'pending' };
    return Promise.resolve({ status: 200, json: () => Promise.resolve(next) });
  };
  return { api: new RelayApi(SERVER, fetch), urls };
}

function prompt(opens = true, cancelAfter = Infinity) {
  const opened: string[] = [];
  let waits = 0;
  const value: SsoPrompt = {
    open: (url) => {
      opened.push(url);
      return Promise.resolve(opens);
    },
    wait: (_provider, work) =>
      work(() => {
        waits += 1;
        return waits > cancelAfter;
      }),
  };
  return { value, opened };
}

function clock() {
  let now = 0;
  return {
    now: () => now,
    sleep: (ms: number) => {
      now += ms;
      return Promise.resolve();
    },
  };
}

const keys = () => generateDeviceKeyPair();

describe('SsoSignIn', () => {
  it('opens the browser, waits for the relay and keeps the grant', async () => {
    const secrets = memorySecrets();
    const time = clock();
    const relay = provider([
      { status: 'pending' },
      { status: 'done', ssoToken: 'grant', expiresAt: 12 * 3_600_000 },
    ]);
    const shown = prompt();
    const sso = new SsoSignIn(secrets, shown.value, time.now, time.sleep);
    const request = {
      serverUrl: SERVER,
      api: relay.api,
      publicKey: keys().publicKey,
      provider: 'Acme',
      interactive: true,
    };

    expect(await sso.token(request)).toBe('grant');
    expect(shown.opened).toEqual([`${SERVER}/v1/sso/start/${FLOW_ID}`]);
    expect(time.now()).toBe(2 * SSO_POLL_MS);
    expect(await sso.token({ ...request, interactive: false })).toBe('grant');
    expect(relay.urls).toHaveLength(3);

    await sso.forget(`${SERVER}/`);
    expect(secrets.values.size).toBe(0);
  });

  it('does not prompt unless asked to and drops grants that are about to expire', async () => {
    const secrets = memorySecrets();
    const time = clock();
    const relay = provider([]);
    const shown = prompt();
    const sso = new SsoSignIn(secrets, shown.value, time.now, time.sleep);
    await secrets.store(
      ssoSecretKey(SERVER),
      JSON.stringify({ ssoToken: 'old', expiresAt: SSO_REUSE_MARGIN_MS }),
    );

    expect(
      await sso.token({
        serverUrl: SERVER,
        api: relay.api,
        publicKey: keys().publicKey,
        provider: 'Acme',
        interactive: false,
      }),
    ).toBeUndefined();
    expect(secrets.values.size).toBe(0);
    expect(shown.opened).toEqual([]);
    expect(relay.urls).toEqual([]);

    await secrets.store(ssoSecretKey(SERVER), 'not json');
    expect(
      await sso.token({
        serverUrl: SERVER,
        api: relay.api,
        publicKey: keys().publicKey,
        provider: 'Acme',
        interactive: false,
      }),
    ).toBeUndefined();
  });

  it.each([
    ['the browser does not open', [], false, Infinity],
    ['the provider refuses', [{ status: 'failed', error: 'denied' }], true, Infinity],
    ['the person cancels', [], true, 2],
    ['the flow runs out of time', [], true, Infinity],
  ])('gives up when %s', async (_case, statuses, opens, cancelAfter) => {
    const time = clock();
    const sso = new SsoSignIn(
      memorySecrets(),
      prompt(opens, cancelAfter).value,
      time.now,
      time.sleep,
    );

    await expect(
      sso.token({
        serverUrl: SERVER,
        api: provider(statuses).api,
        publicKey: keys().publicKey,
        provider: 'Acme',
        interactive: true,
      }),
    ).rejects.toMatchObject({ code: 'sso_unfinished', message: /Signing in with Acme/ });
  });
});
