# Milestone notes

## M0. Scaffold (2026-12-07)

**What works**

- A pnpm monorepo with five packages: protocol, core, extension, server and test-utils.
- Strict TypeScript, type-aware ESLint, Prettier, Vitest with coverage thresholds on protocol and core, and a comment checker.
- The extension activates and shows the CoEdit sidebar with Participants, Shared Files and Session views, each with welcome text.
- The relay answers `GET /v1/health` with its protocol version, rejects bad configuration with a clear error, and builds into a Docker image.
- A GitHub Actions workflow runs every check on Linux, macOS and Windows, plus the extension integration tests and a Docker health check.

**How to see it**

1. Run `pnpm install` and `pnpm build`.
2. In VS Code, start the "Run CoEdit extension" debug configuration. The CoEdit icon appears in the activity bar.
3. Run `pnpm --filter @coedit/server dev` and open `http://localhost:8080/v1/health`.

**Known limits**

- No repository remote exists yet, so CI has not run. Everything was verified locally on macOS only.
- The Docker image was not built locally because the Docker daemon was not running. CI builds and health-checks it.
