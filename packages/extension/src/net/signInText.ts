import { RelayApiError } from '@coedit/core';

const refusals: Readonly<Record<string, string>> = {
  github_required:
    'This CoEdit server only lets in people with a linked GitHub account. Run "CoEdit: Link GitHub Account" and try again.',
  sso_required:
    'This CoEdit server needs you to sign in with your organization. Try again and finish signing in in your browser.',
  org_not_allowed:
    'Your GitHub account is not in an organization this CoEdit server allows. Ask the person who runs the server for access.',
  domain_not_allowed:
    'Your email domain is not one this CoEdit server allows. Ask the person who runs the server for access.',
  invalid_sso_token: 'Your organization sign-in has expired. Try again.',
  invalid_github_token:
    'GitHub did not accept your linked account. Run "CoEdit: Link GitHub Account" again and try once more.',
  sso_unavailable: 'Single sign-on is not set up on this CoEdit server.',
};

export class SignInRefusedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SignInRefusedError';
  }
}

export function refusalText(code: string): string | null {
  return refusals[code] ?? null;
}

export function explainRefusal(error: unknown): unknown {
  if (!(error instanceof RelayApiError)) {
    return error;
  }
  const text = refusalText(error.code);
  return text === null ? error : new SignInRefusedError(error.code, text);
}
