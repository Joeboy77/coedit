import { readSecrets, SecretMasker, type Secret } from '@coedit/core';

export const MAX_SECRET_FILES = 200;
export const MAX_SECRET_FILE_BYTES = 256 * 1024;

const DOTENV = /^\.env(\..+)?$|\.env$/i;
const KEY_FILE = /\.(pem|key|p8|asc)$|^id_(rsa|dsa|ecdsa|ed25519)$/i;
const CREDENTIAL_JSON = /(secret|credential|token|service[-_]?account|key).*\.json$/i;
const CONFIG_FILES = new Set(['.npmrc', '.pypirc', '.netrc', '.yarnrc.yml', '.dockercfg']);
const PEM_BLOCK = '-----BEGIN ';

export interface SecretFile {
  readonly path: string;
  readonly content: string;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function isSecretFile(path: string): boolean {
  const name = baseName(path);
  return (
    DOTENV.test(name) ||
    KEY_FILE.test(name) ||
    CREDENTIAL_JSON.test(name) ||
    CONFIG_FILES.has(name.toLowerCase())
  );
}

export function isDotenv(path: string): boolean {
  return DOTENV.test(baseName(path));
}

export function secretsFrom(
  files: readonly SecretFile[],
  environment: Readonly<Record<string, string | undefined>>,
): Secret[] {
  const secrets: Secret[] = [];
  for (const file of files) {
    if (!isSecretFile(file.path) && !file.content.includes(PEM_BLOCK)) {
      continue;
    }
    const found = readSecrets(file.path, file.content);
    secrets.push(...found);
    if (isDotenv(file.path)) {
      for (const { name } of found) {
        const value = environment[name];
        if (value !== undefined) {
          secrets.push({ name, value });
        }
      }
    }
  }
  return secrets;
}

export function compilePatterns(sources: unknown, onInvalid: (pattern: string) => void): RegExp[] {
  const patterns: RegExp[] = [];
  for (const source of Array.isArray(sources) ? sources : []) {
    if (typeof source !== 'string' || source.length === 0) {
      continue;
    }
    try {
      patterns.push(new RegExp(source, 'g'));
    } catch {
      onInvalid(source);
    }
  }
  return patterns;
}

export function maskerFor(
  files: readonly SecretFile[],
  environment: Readonly<Record<string, string | undefined>>,
  patterns: readonly RegExp[],
): SecretMasker {
  return new SecretMasker(secretsFrom(files, environment), patterns);
}
