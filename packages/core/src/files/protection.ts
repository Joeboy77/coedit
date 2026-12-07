import ignore, { type Ignore } from 'ignore';

export const DEFAULT_PROTECTED_PATTERNS: readonly string[] = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.keystore',
  'id_rsa*',
  'id_ed25519*',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.aws/',
  '.ssh/',
  'credentials.*',
  'secrets.*',
  '*.tfstate',
  'serviceAccount*.json',
];

export const ALWAYS_HIDDEN_PATTERNS: readonly string[] = ['.git/'];

export type Visibility = 'shared' | 'hidden' | 'protected';

export interface GitIgnoreFile {
  readonly directory: string;
  readonly content: string;
}

export interface ProtectionSources {
  readonly gitignores: readonly GitIgnoreFile[];
  readonly coeditignore: string | null;
  readonly patterns: readonly string[];
  readonly protectGitignored: boolean;
}

interface ScopedIgnore {
  readonly directory: string;
  readonly rules: Ignore;
}

function testPath(path: string, isDirectory: boolean): string {
  return isDirectory ? `${path}/` : path;
}

export class ProtectionRules {
  private constructor(
    private readonly hidden: Ignore,
    private readonly secrets: Ignore,
    private readonly gitignored: readonly ScopedIgnore[],
  ) {}

  static from(sources: ProtectionSources): ProtectionRules {
    const secrets = ignore()
      .add([...DEFAULT_PROTECTED_PATTERNS])
      .add([...sources.patterns]);
    if (sources.coeditignore !== null) {
      secrets.add(sources.coeditignore);
    }
    const gitignored = sources.protectGitignored
      ? sources.gitignores.map((file) => ({
          directory: file.directory,
          rules: ignore().add(file.content),
        }))
      : [];
    return new ProtectionRules(ignore().add([...ALWAYS_HIDDEN_PATTERNS]), secrets, gitignored);
  }

  static defaults(): ProtectionRules {
    return ProtectionRules.from({
      gitignores: [],
      coeditignore: null,
      patterns: [],
      protectGitignored: true,
    });
  }

  classify(path: string, isDirectory = false): Visibility {
    const candidate = testPath(path, isDirectory);
    if (this.hidden.ignores(candidate)) {
      return 'hidden';
    }
    if (this.secrets.ignores(candidate)) {
      return 'protected';
    }
    return this.isGitignored(path, isDirectory) ? 'hidden' : 'shared';
  }

  isShared(path: string, isDirectory = false): boolean {
    return this.classify(path, isDirectory) === 'shared';
  }

  private isGitignored(path: string, isDirectory: boolean): boolean {
    return this.gitignored.some(({ directory, rules }) => {
      if (directory === '') {
        return rules.ignores(testPath(path, isDirectory));
      }
      if (!path.startsWith(`${directory}/`)) {
        return false;
      }
      return rules.ignores(testPath(path.slice(directory.length + 1), isDirectory));
    });
  }
}
