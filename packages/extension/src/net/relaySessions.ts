import {
  RelayApi,
  RelayApiError,
  type HttpFetch,
  type RelayCredentials,
  type RelaySession,
} from '@coedit/core';
import type { DeviceKeyPair, RelayPolicyInfo } from '@coedit/protocol';
import { explainRefusal } from './signInText.js';

export const TOKEN_REFRESH_MARGIN_MS = 60_000;
export const POLICY_CACHE_MS = 10 * 60_000;

export type SignInPurpose = 'host' | 'join';

export interface SignedIn {
  readonly api: RelayApi;
  readonly session: RelaySession;
}

export interface SsoRequest {
  readonly serverUrl: string;
  readonly api: RelayApi;
  readonly publicKey: Uint8Array;
  readonly provider: string;
  readonly interactive: boolean;
}

export interface CredentialSource {
  github(scopes: readonly string[], required: boolean): Promise<string | undefined>;
  sso(request: SsoRequest): Promise<string | undefined>;
  forgetSso(serverUrl: string): Promise<void>;
}

export const NO_CREDENTIALS: CredentialSource = {
  github: () => Promise.resolve(undefined),
  sso: () => Promise.resolve(undefined),
  forgetSso: () => Promise.resolve(),
};

export function needsGitHub(policy: RelayPolicyInfo, purpose: SignInPurpose): boolean {
  return (
    policy.signIn === 'github' ||
    policy.githubScopes.includes('read:org') ||
    (purpose === 'host' && policy.createRooms === 'github')
  );
}

export function needsSso(policy: RelayPolicyInfo, purpose: SignInPurpose): boolean {
  return (
    policy.sso !== null &&
    (policy.signIn === 'sso' || (purpose === 'host' && policy.createRooms === 'sso'))
  );
}

interface CachedPolicy {
  readonly policy: Promise<RelayPolicyInfo>;
  readonly fetchedAt: number;
}

export class RelaySessions {
  private readonly cache = new Map<string, Promise<SignedIn>>();
  private readonly policies = new Map<string, CachedPolicy>();

  constructor(
    private readonly keys: () => Promise<DeviceKeyPair>,
    private readonly fetch: HttpFetch,
    private readonly now: () => number = Date.now,
    private readonly credentials: CredentialSource = NO_CREDENTIALS,
  ) {}

  async signIn(
    serverUrl: string,
    name: string,
    purpose: SignInPurpose = 'join',
  ): Promise<SignedIn> {
    try {
      return await this.attempt(serverUrl, name, purpose);
    } catch (error) {
      if (!(error instanceof RelayApiError) || error.code !== 'invalid_sso_token') {
        throw explainRefusal(error);
      }
    }
    await this.credentials.forgetSso(serverUrl);
    try {
      return await this.attempt(serverUrl, name, purpose);
    } catch (error) {
      throw explainRefusal(error);
    }
  }

  private async attempt(
    serverUrl: string,
    name: string,
    purpose: SignInPurpose,
  ): Promise<SignedIn> {
    const api = new RelayApi(serverUrl, this.fetch);
    const keys = await this.keys();
    const credentials = await this.credentialsFor(serverUrl, api, keys, purpose);
    const cacheKey = [
      serverUrl,
      name,
      credentials.githubToken ?? '',
      credentials.ssoToken ?? '',
    ].join('\n');
    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) {
      const signedIn = await cached.catch(() => null);
      if (signedIn !== null && signedIn.session.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now()) {
        return signedIn;
      }
    }
    const pending = api
      .authenticate(keys, name, credentials)
      .then((session): SignedIn => ({ api, session }));
    this.cache.set(cacheKey, pending);
    pending.catch(() => {
      if (this.cache.get(cacheKey) === pending) {
        this.cache.delete(cacheKey);
      }
    });
    return pending;
  }

  private async credentialsFor(
    serverUrl: string,
    api: RelayApi,
    keys: DeviceKeyPair,
    purpose: SignInPurpose,
  ): Promise<RelayCredentials> {
    const policy = await this.policyOf(serverUrl, api);
    const githubToken = await this.credentials.github(
      policy.githubScopes,
      needsGitHub(policy, purpose),
    );
    const ssoToken =
      policy.sso === null
        ? undefined
        : await this.credentials.sso({
            serverUrl,
            api,
            publicKey: keys.publicKey,
            provider: policy.sso.name,
            interactive: needsSso(policy, purpose),
          });
    return { githubToken, ssoToken };
  }

  private policyOf(serverUrl: string, api: RelayApi): Promise<RelayPolicyInfo> {
    const cached = this.policies.get(serverUrl);
    if (cached !== undefined && this.now() - cached.fetchedAt < POLICY_CACHE_MS) {
      return cached.policy;
    }
    const policy = api.policy();
    const entry = { policy, fetchedAt: this.now() };
    this.policies.set(serverUrl, entry);
    policy.catch(() => {
      if (this.policies.get(serverUrl) === entry) {
        this.policies.delete(serverUrl);
      }
    });
    return policy;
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
