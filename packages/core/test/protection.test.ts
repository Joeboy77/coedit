import { describe, expect, it } from 'vitest';
import { ProtectionRules, type ProtectionSources } from '../src/files/protection.js';

function rules(overrides: Partial<ProtectionSources> = {}): ProtectionRules {
  return ProtectionRules.from({
    gitignores: [],
    coeditignore: null,
    patterns: [],
    protectGitignored: true,
    ...overrides,
  });
}

describe('ProtectionRules defaults', () => {
  it.each([
    '.env',
    '.env.local',
    'config/.env.production',
    'certs/server.pem',
    'deploy.key',
    'id_rsa',
    'id_ed25519.pub',
    '.npmrc',
    'credentials.json',
    'secrets.yaml',
    'infra/terraform.tfstate',
    'serviceAccountKey.json',
  ])('protect %s', (path) => {
    expect(rules().classify(path)).toBe('protected');
  });

  it('protect secret folders and everything in them', () => {
    expect(rules().classify('.ssh', true)).toBe('protected');
    expect(rules().classify('.aws/credentials')).toBe('protected');
  });

  it('always hide the Git folder', () => {
    expect(rules().classify('.git', true)).toBe('hidden');
    expect(rules().classify('.git/config')).toBe('hidden');
  });

  it.each(['src/index.ts', 'README.md', 'environment.ts', 'keys/readme.md', '.envrc.example'])(
    'share %s',
    (path) => {
      expect(rules().classify(path)).toBe('shared');
    },
  );
});

describe('ProtectionRules sources', () => {
  it('hide gitignored files without placeholders, as D8 decides', () => {
    const protection = rules({ gitignores: [{ directory: '', content: 'node_modules/\ndist\n' }] });

    expect(protection.classify('node_modules', true)).toBe('hidden');
    expect(protection.classify('node_modules/x/index.js')).toBe('hidden');
    expect(protection.classify('dist/bundle.js')).toBe('hidden');
    expect(protection.classify('src/dist.ts')).toBe('shared');
  });

  it('show a placeholder when a secret rule and a gitignore both match', () => {
    const protection = rules({ gitignores: [{ directory: '', content: '.env\n' }] });

    expect(protection.classify('.env')).toBe('protected');
  });

  it('apply nested gitignores relative to their folder', () => {
    const protection = rules({ gitignores: [{ directory: 'web', content: '/build\n*.log\n' }] });

    expect(protection.classify('web/build/app.js')).toBe('hidden');
    expect(protection.classify('web/src/debug.log')).toBe('hidden');
    expect(protection.classify('build/app.js')).toBe('shared');
    expect(protection.classify('api/debug.log')).toBe('shared');
  });

  it('share gitignored files when the host turns that off', () => {
    const protection = rules({
      gitignores: [{ directory: '', content: 'dist/\n' }],
      protectGitignored: false,
    });

    expect(protection.classify('dist/app.js')).toBe('shared');
    expect(protection.classify('.env')).toBe('protected');
  });

  it('add patterns from settings and .coeditignore', () => {
    const protection = rules({ patterns: ['*.sqlite'], coeditignore: 'private/\n' });

    expect(protection.classify('data/app.sqlite')).toBe('protected');
    expect(protection.classify('private/notes.md')).toBe('protected');
  });

  it('let .coeditignore un-protect a path with negation', () => {
    const protection = rules({ coeditignore: '!.env.example\n!config/secrets.schema.json\n' });

    expect(protection.classify('.env.example')).toBe('shared');
    expect(protection.classify('config/secrets.schema.json')).toBe('shared');
    expect(protection.classify('.env.local')).toBe('protected');
  });

  it('never let negation reveal the Git folder', () => {
    expect(rules({ coeditignore: '!.git/\n' }).classify('.git/HEAD')).toBe('hidden');
  });

  it('offer defaults that protect without any files', () => {
    expect(ProtectionRules.defaults().isShared('src/a.ts')).toBe(true);
    expect(ProtectionRules.defaults().isShared('.env')).toBe(false);
  });
});
