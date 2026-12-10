# Contributing to CoEdit

Thanks for wanting to help. CoEdit is a VS Code extension for editing code together in real time, plus the small relay server that connects people. Bug reports, ideas, documentation fixes and code are all welcome.

## Ways to help

- **Report a bug.** Open an issue with what you did, what you expected and what happened. Include your VS Code version, operating system and CoEdit version. Inside VS Code, `CoEdit: Report a Problem…` opens a prefilled issue with secrets removed.
- **Suggest a feature.** Open an issue that describes the problem you want solved, not only the solution.
- **Fix something.** Issues labelled `good first issue` are a good place to start. For anything bigger than a small fix, open an issue first so we can agree on the approach before you spend time on it.
- **Report a security problem privately.** Do not open a public issue. See [SECURITY.md](SECURITY.md).

## Setting up

You need Node 22 and pnpm 9.

```sh
git clone https://github.com/Joeboy77/coedit.git
cd coedit
pnpm install
pnpm check
```

`pnpm check` runs everything CI runs except the VS Code integration tests. If it passes, your setup works.

## Running CoEdit locally

| What               | How                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| The extension      | Run `pnpm --filter coedit dev`, then start the **Run CoEdit extension** debug configuration in VS Code |
| The relay          | `pnpm --filter @coedit/server dev`. Copy `packages/server/.env.example` to `.env` and fill it in first |
| The browser client | `pnpm --filter @coedit/web dev:host` starts a local relay and a test host to join from a browser       |

To try a session on one computer, open two VS Code windows with the development extension, share from one and join from the other.

## Project layout

| Package               | What it holds                                                                                                                 |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `packages/protocol`   | Message formats, encryption and the zod schemas every message is checked against                                              |
| `packages/core`       | Shared logic: syncing, presence, comments, the room client. No `vscode` and no Node built-ins, so it also runs in the browser |
| `packages/extension`  | The VS Code extension. The only package that imports `vscode`                                                                 |
| `packages/server`     | The relay. It forwards encrypted messages and never sees code                                                                 |
| `packages/web`        | The browser client served by the relay                                                                                        |
| `packages/test-utils` | Headless clients, fixtures and benchmarks                                                                                     |
| `scripts`             | Repository tooling                                                                                                            |

## Rules every change must follow

These keep CoEdit private and reliable. Pull requests that break them cannot be merged.

1. **No comments in code or tests.** Names, types and tests carry the meaning. `pnpm check:comments` enforces this.
2. **Yjs does all syncing.** Do not write your own sync or merge logic.
3. **The host owns disk, Git and execution.** Only the host's computer reads or writes its files, runs Git, runs commands or runs debuggers.
4. **Protected files never leave the host.** Files like `.env`, keys and anything the user protects must never be sent anywhere, not even as a path in a diff.
5. **The room key never reaches the server.** It lives only in the part of the invite link after `#`, in memory and in VS Code's SecretStorage.
6. **Check every network message with zod.** Data from the network arrives as `unknown` and is narrowed with a schema.
7. **No native Node modules in the extension**, and no telemetry unless the user opts in.
8. **No sign-in is required.** Identity is a device key plus a display name, and the host always approves who joins.

Changes to the wire protocol, new network endpoints and new native dependencies need a maintainer's agreement in an issue before any code is written.

## Code style

- TypeScript in strict mode. No `any`.
- Files are `camelCase.ts`. Types and classes are `PascalCase`, functions and variables `camelCase`, protocol constants `SCREAMING_SNAKE_CASE`.
- Keep modules small and focused. A file over about 300 lines is a sign it should be split.
- Prettier formats everything (`pnpm format`) and ESLint checks it (`pnpm lint`).
- Messages shown to users are plain language. Technical detail goes to the CoEdit output channel through the logger, which removes secrets.

## Tests

| Command               | What it runs                                                                       |
| --------------------- | ---------------------------------------------------------------------------------- |
| `pnpm test`           | Unit tests                                                                         |
| `pnpm test:coverage`  | Unit tests with coverage. `protocol` and `core` must stay at or above 90% of lines |
| `pnpm test:extension` | Integration tests in a downloaded copy of VS Code                                  |
| `pnpm bench`          | Latency, bandwidth and large-workspace benchmarks                                  |

- Every change comes with tests. A bug fix includes a test that fails without the fix.
- Test names read as sentences that state the behaviour, for example `rejects paths that escape the shared folder`.
- Never skip, loosen or retry a test to make it pass. Tests that check two copies end up the same, and tests that check protected files never leak, are especially important.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Make your change, with tests.
3. Run `pnpm check`, and `pnpm test:extension` if you touched the extension.
4. Open a pull request that explains what changed and why, and link the issue it fixes. Add a line to `packages/extension/CHANGELOG.md` under a heading for the next version if users will notice the change.
5. CI must pass on Windows, macOS and Linux before review.

Keep pull requests focused on one thing. Small pull requests get reviewed faster.

## Licence

By contributing, you agree that your contributions are licensed under the [MIT licence](LICENSE).
