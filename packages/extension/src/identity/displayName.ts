import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';

export const MAX_DISPLAY_NAME_LENGTH = 64;
const GIT_TIMEOUT_MS = 2_000;

export function normaliseDisplayName(value: string): string | null {
  const name = value.replace(/\s+/g, ' ').trim().slice(0, MAX_DISPLAY_NAME_LENGTH).trim();
  return name === '' ? null : name;
}

function gitUserName(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['config', '--get', 'user.name'],
      { timeout: GIT_TIMEOUT_MS },
      (error, stdout) => {
        resolve(error === null ? normaliseDisplayName(stdout) : null);
      },
    );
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
  return normaliseDisplayName(configured) ?? (await gitUserName()) ?? systemUserName() ?? 'Guest';
}
