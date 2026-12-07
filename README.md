# CoEdit

Real-time collaborative editing for VS Code. Share a file, a folder or a whole workspace with a link, approve who joins, and edit the same code together with everyone's cursors visible.

CoEdit is in early development. See `plan.md` for the roadmap and `docs/` for the product and technical specifications.

## How it works

1. Share a file with "Share with CoEdit". CoEdit copies an invite link.
2. Your teammate opens the link and VS Code asks you to let them in, as an editor or a viewer.
3. Everything you type is end-to-end encrypted. The relay only forwards ciphertext, and the key never leaves the link.

No account is needed. You can link GitHub to show a verified badge.

## Running a relay

```sh
pnpm build
PUBLIC_URL=https://relay.example.com node packages/server/dist/main.cjs
```

Settings are environment variables: `PORT`, `PUBLIC_URL`, `MAX_PARTICIPANTS`, `MAX_MESSAGE_BYTES`, `MAX_ROOMS`, `HOST_GRACE_SECONDS`, `TRUST_PROXY`, `SERVER_SECRET` and `EXTENSION_ID`. The wire protocol is in `docs/protocol-v1.md`.

## Development

Requires Node 22 and pnpm 9.

```sh
pnpm install
pnpm check
pnpm test:extension
```

## Licence

MIT
