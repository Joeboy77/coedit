import { RelayApi, type HttpFetch, type RelaySession } from '@coedit/core';
import type { DeviceKeyPair } from '@coedit/protocol';

export const TOKEN_REFRESH_MARGIN_MS = 60_000;

export interface SignedIn {
  readonly api: RelayApi;
  readonly session: RelaySession;
}

export class RelaySessions {
  private readonly cache = new Map<string, Promise<SignedIn>>();

  constructor(
    private readonly keys: () => Promise<DeviceKeyPair>,
    private readonly fetch: HttpFetch,
    private readonly now: () => number = Date.now,
  ) {}

  async signIn(serverUrl: string, name: string, githubToken?: string): Promise<SignedIn> {
    const cacheKey = `${serverUrl}\n${name}\n${githubToken ?? ''}`;
    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) {
      const signedIn = await cached.catch(() => null);
      if (signedIn !== null && signedIn.session.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now()) {
        return signedIn;
      }
    }
    const pending = this.fresh(serverUrl, name, githubToken);
    this.cache.set(cacheKey, pending);
    pending.catch(() => {
      if (this.cache.get(cacheKey) === pending) {
        this.cache.delete(cacheKey);
      }
    });
    return pending;
  }

  private async fresh(serverUrl: string, name: string, githubToken?: string): Promise<SignedIn> {
    const api = new RelayApi(serverUrl, this.fetch);
    const session = await api.authenticate(await this.keys(), name, githubToken);
    return { api, session };
  }
}

export const nodeFetch: HttpFetch = async (url, request) => {
  const response = await fetch(url, {
    method: request.method,
    headers: request.headers,
    ...(request.body === undefined ? {} : { body: request.body }),
  });
  return { status: response.status, json: () => response.json() };
};
