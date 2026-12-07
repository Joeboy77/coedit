import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';

export const MAX_DISPLAY_NAME_LENGTH = 64;
export const MAX_EMAIL_LENGTH = 254;
const GIT_TIMEOUT_MS = 2_000;

export function normaliseDisplayName(value: string): string | null {
  const name = value.replace(/\s+/g, ' ').trim().slice(0, MAX_DISPLAY_NAME_LENGTH).trim();
  return name === '' ? null : name;
}

export function normaliseEmail(value: string): string | null {
  const email = value.trim();
  return email.length <= MAX_EMAIL_LENGTH && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)
    ? email
    : null;
}

export function gitConfigValue(key: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['config', '--get', key], { timeout: GIT_TIMEOUT_MS }, (error, stdout) => {
      resolve(error === null ? stdout.trim() || null : null);
    });
  });
}

function systemUserName(): string | null {
  try {
    return normaliseDisplayName(userInfo().username);
  } catch {
    return null;
  }
}

export async function resolveDisplayName(configured: string): Promise<string> {
  const fromGit = await gitConfigValue('user.name');
  return (
    normaliseDisplayName(configured) ??
    (fromGit === null ? null : normaliseDisplayName(fromGit)) ??
    systemUserName() ??
    'Guest'
  );
}

export async function suggestedCreditEmail(configured: string): Promise<string | null> {
  const fromGit = await gitConfigValue('user.email');
  return normaliseEmail(configured) ?? (fromGit === null ? null : normaliseEmail(fromGit));
}
