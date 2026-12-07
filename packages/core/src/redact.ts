export const REDACTED = '[redacted]';
export const MIN_SECRET_LENGTH = 6;

const KEY_FRAGMENT = /([#&?]k=)[^&\s]+/g;
const INVITE_PARAMETER = /([?&]i=)[^&#\s]+/g;
const AUTHORIZATION = /(bearer\s+)\S+/gi;
const LONG_TOKEN = /[A-Za-z0-9_-]{32,}(?:\.[A-Za-z0-9_-]+)*/g;

export function redact(text: string, secrets: Iterable<string> = []): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length >= MIN_SECRET_LENGTH) {
      result = result.split(secret).join(REDACTED);
    }
  }
  return result
    .replace(KEY_FRAGMENT, `$1${REDACTED}`)
    .replace(INVITE_PARAMETER, `$1${REDACTED}`)
    .replace(AUTHORIZATION, `$1${REDACTED}`)
    .replace(LONG_TOKEN, REDACTED);
}
