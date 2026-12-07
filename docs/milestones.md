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

## M1. Single-file live sync (2026-12-07)

**What works**

- A host shares one file with "Share with CoEdit" and gets an invite code on the clipboard. A guest runs "CoEdit: Join Session from Link…", pastes the code, and the file opens in a `coedit:` editor.
- Edits flow both ways in real time, including simultaneous edits on the same line, emoji, accented and non-Latin text, and CRLF line endings.
- Everything on the wire is encrypted with the room key, which never reaches the relay. The relay forwards frames it cannot read and never logs their contents.
- Keystrokes typed while a remote edit is being applied are never lost.
- The guest's session ends with a message when the host leaves or the connection drops.

**How to see it**

1. Run `pnpm build`, then `pnpm --filter @coedit/server dev` to start a relay on `http://localhost:8080`.
2. Start the "Run CoEdit extension" debug configuration twice to get two Extension Development Host windows.
3. In the first window, open a file and run "Share with CoEdit". In the second, run "CoEdit: Join Session from Link…" and paste the code.

**Evidence**

| Check | Result |
|---|---|
| Unit and fuzz tests | 228 passing |
| Convergence fuzz, 3 to 5 clients with drops and rejoins | 1,000 scenarios passing locally |
| Binding fuzz, interleaved typing and remote edits | 1,000 scenarios passing locally |
| Integration tests in VS Code 1.149 | 8 passing, VS Code as host and as guest |

**Known limits**

- One file per session. A host who closes the shared file stops applying guest edits until reopening it.
- A guest's save does not write to the host's disk. The host saves as usual.
- The acceptance test uses VS Code against a headless peer. Two real VS Code windows were not driven by automation.
- A single update larger than 1 MiB after compression is refused by the relay. See DECISIONS.md.

