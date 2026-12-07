import { generateDeviceKeyPair, initCrypto } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import { RelaySessions, TOKEN_REFRESH_MARGIN_MS } from '../../src/net/relaySessions.js';

beforeAll(initCrypto);

function server(expiresIn: number, now: () => number) {
  let signIns = 0;
  let fail = false;
  const fetch = (url: string) => {
    if (fail) {
      return Promise.resolve({ status: 503, json: () => Promise.resolve({ error: 'down' }) });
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
