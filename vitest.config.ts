import { defineConfig } from 'vitest/config';

const strictCoverage = { lines: 90, functions: 90, branches: 90, statements: 90 };

const project = (name: string, root: string, include: string[]) => ({
  test: { name, root, include },
});

export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      project('protocol', 'packages/protocol', ['test/**/*.test.ts']),
      project('core', 'packages/core', ['test/**/*.test.ts']),
      project('server', 'packages/server', ['test/**/*.test.ts']),
      project('test-utils', 'packages/test-utils', ['test/**/*.test.ts']),
      project('extension', 'packages/extension', ['test/unit/**/*.test.ts']),
      project('web', 'packages/web', ['test/**/*.test.ts']),
      project('scripts', 'scripts', ['**/*.test.ts']),
    ],
    coverage: {
      provider: 'v8',
      include: [
        'packages/{protocol,core,server,test-utils}/src/**/*.ts',
        'scripts/comments/**/*.ts',
      ],
      exclude: ['packages/server/src/main.ts', '**/*.test.ts'],
      reporter: ['text', 'html', 'lcov'],
      thresholds: {
        'packages/protocol/src/**': strictCoverage,
        'packages/core/src/**': strictCoverage,
      },
    },
  },
});
