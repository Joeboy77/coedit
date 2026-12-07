import { maskFor } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import {
  compilePatterns,
  isDotenv,
  isSecretFile,
  maskerFor,
  secretsFrom,
} from '../../src/run/secretSources.js';

describe('secret sources', () => {
  it('recognises files that hold secrets', () => {
    for (const path of [
      '.env',
      'app/.env.local',
      'prod.env',
      'certs/server.pem',
      '.ssh/id_ed25519',
      'gcp-service-account.json',
      'config/secrets.json',
      '.npmrc',
    ]) {
      expect(isSecretFile(path)).toBe(true);
    }
    for (const path of ['src/env.ts', 'package.json', 'notes.txt', '.envrc.md']) {
      expect(isSecretFile(path)).toBe(false);
    }
    expect(isDotenv('a/.env.production')).toBe(true);
    expect(isDotenv('.npmrc')).toBe(false);
  });

  it('reads dotenv values, the host values they name, and PEM blocks anywhere', () => {
    const secrets = secretsFrom(
      [
        { path: '.env', content: 'API_KEY=placeholder\nOTHER=value-1234' },
        {
          path: 'notes/key.txt',
          content: '-----BEGIN KEY-----\nAbc123Abc123Abc123\n-----END KEY-----',
        },
        { path: 'notes/readme.txt', content: 'TOKEN=not-read-here' },
      ],
      { API_KEY: 'real-secret-from-env', UNRELATED: 'host-only-value' },
    );
    expect(secrets).toEqual([
      { name: 'API_KEY', value: 'placeholder' },
      { name: 'OTHER', value: 'value-1234' },
      { name: 'API_KEY', value: 'real-secret-from-env' },
      { name: 'key.txt', value: 'Abc123Abc123Abc123' },
    ]);
  });

  it('compiles valid patterns and reports invalid ones', () => {
    const invalid: string[] = [];
    const patterns = compilePatterns(['ghp_[A-Za-z0-9]+', '(', '', 7], (pattern) => {
      invalid.push(pattern);
    });
    expect(patterns).toHaveLength(1);
    expect(invalid).toEqual(['(']);
    expect(compilePatterns('nope', () => undefined)).toEqual([]);
    const masker = maskerFor([{ path: '.env', content: 'PASS=hunter22' }], {}, patterns);
    expect(masker.mask('hunter22 ghp_abc')).toBe(`${maskFor('PASS')} ${maskFor(null)}`);
  });
});
