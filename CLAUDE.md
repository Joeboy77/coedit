# CoEdit

Real-time collaborative editing for VS Code, with Google Docs-style co-editing of code.

Read these before working:

- `plan.md`: order of work, quality bar, owner decisions, progress tracker.
- `docs/build-spec.md`: technical design. `docs/prd.md`: product behaviour.
- `DECISIONS.md`: every design decision so far.

## Non-negotiables

- No comments in code or tests. Names, types and tests carry the meaning. `pnpm check:comments` enforces it.
- Yjs for all sync. Never write custom sync logic.
- The host owns disk, Git and execution. Only the host runs Git.
- Protected files never leave the host process.
- The room key lives only in the link fragment, memory and SecretStorage. It is never sent to the server.
- Validate every network message with zod.
- No native Node modules in the extension. No telemetry without opt-in.
- No sign-in is required. Identity is a device key plus a display name. Host approval is always required.

## Layout

`packages/protocol` and `packages/core` never import vscode or Node built-ins. `packages/extension` is the only package that imports vscode. `packages/server` is the relay. `packages/test-utils` holds headless clients and fixtures. `scripts` holds repository tooling.

## Workflow

- Work milestone by milestone as in `plan.md`. A milestone starts only after the previous one meets the Definition of Done.
- Log decisions in `DECISIONS.md`. Write a demo note in `docs/milestones.md` per milestone.
- Ask the owner before changing locked decisions, changing the protocol after M3, adding native dependencies or adding network endpoints.

## Commands

Node 22 is required. On this machine it is installed through Homebrew as `node@22`, so prefix commands with `PATH=/opt/homebrew/opt/node@22/bin:$PATH` when the default `node` is older.

| Command                                                | Purpose                                                                                        |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `pnpm install`                                         | Install dependencies                                                                           |
| `pnpm check`                                           | Everything CI runs except the extension integration tests                                      |
| `pnpm test` / `pnpm test:coverage`                     | Unit tests                                                                                     |
| `pnpm test:extension`                                  | Extension integration tests in a downloaded VS Code                                            |
| `pnpm lint` / `pnpm typecheck` / `pnpm check:comments` | Static checks                                                                                  |
| `pnpm build`                                           | Bundle the extension and the server                                                            |
| `pnpm --filter coedit dev`                             | Rebuild the extension on change. Launch it with the "Run CoEdit extension" debug configuration |
| `pnpm --filter @coedit/server dev`                     | Run the relay with reload on change                                                            |
