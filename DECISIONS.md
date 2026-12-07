# Decisions

Each entry records the date, the decision, the reason and the alternatives considered. Owner decisions are marked.

## 2026-12-07. Build directly on Yjs (owner, D1)

- **Decision:** CoEdit builds its own extension and relay directly on Yjs and y-protocols.
- **Reason:** Full control over the protocol, encryption, keep-alive storage and protection rules, as the build spec assumes.
- **Alternatives:** Fork or extend Eclipse Open Collaboration Tools after a two-week evaluation.

## 2026-12-07. Final name CoEdit (owner, D2)

- **Decision:** The product is named CoEdit and its code identifier is `coedit`. The publisher ID is chosen when publishing is set up, and until then `coedit` is a placeholder held in `packages/extension/src/constants.ts` and the extension manifest.
- **Reason:** The owner likes the working name.
- **Alternatives:** Choose a new name before M3.

## 2026-12-07. MIT licence, fully open source (owner, D3)

- **Decision:** All of CoEdit is open source under MIT.
- **Reason:** Trust for a tool that sees source code, and ease of adoption. Matches Yjs.
- **Alternatives:** Open core, Apache-2.0, AGPL-3.0, commercial.

## 2026-12-07. One hosted relay region (owner, D4)

- **Decision:** The CoEdit team hosts one relay region. The provider and region are chosen at deploy time, so the relay ships as a portable Docker image.
- **Reason:** Keeps the default experience zero-setup while staying cheap to run.
- **Alternatives:** Self-host only, or several regions.

## 2026-12-07. Keep-alive retention of 30 days (owner, D5)

- **Decision:** Keep-alive rooms with no connection for 30 days are deleted.
- **Reason:** The PRD's proposal. Covers holidays without keeping data indefinitely.
- **Alternatives:** 7 or 90 days.

## 2026-12-07. No sign-in for anyone (owner, D6 and D10)

- **Decision:** Hosts and guests use CoEdit without an account. On first use CoEdit asks for a display name and credit email, prefilled from git config, and creates an Ed25519 device key stored in SecretStorage. The server authenticates by challenge and signature. Host approval is always required and cannot be turned off. GitHub sign-in is optional and adds an avatar and a verified badge.
- **Reason:** The owner wants anyone with CoEdit installed to join from a link and an approval.
- **Consequences:** Replaces the build spec's locked GitHub identity decision and PRD JN-1. Removes the `coedit.requireApproval` and `coedit.allowAnonymous` settings. Abuse limits move to per-key and per-IP rate limits. A new machine is a new identity.
- **Alternatives:** GitHub sign-in for everyone. Sign-in for hosts only.

## 2026-12-07. History recording on by default (owner, D7)

- **Decision:** History recording is on by default, with a visible indicator, host control per room and deletion.
- **Reason:** The PRD's proposal. Replay and stats are only useful if recording is on.
- **Alternatives:** Off by default.

## 2026-12-07. Gitignored files hidden from guests (owner, D8)

- **Decision:** Locked placeholders appear only for files protected by built-in rules, `.coeditignore` or the `coedit.protectedPatterns` setting. Files protected only by `.gitignore` are hidden entirely.
- **Reason:** Otherwise every guest's explorer would list `node_modules` and build output as locked entries.
- **Alternatives:** Placeholders for every protected file.

## 2026-12-07. Node 22 LTS (owner, D9)

- **Decision:** The server and tooling target Node 22, with `engines` set to `^22.13.0` and `engine-strict` on.
- **Reason:** Node 20, named in the spec, is past end of life. Node 22 is a supported LTS line with wide hosting support.
- **Alternatives:** Node 24 LTS.

## 2026-12-07. No comments in code (owner)

- **Decision:** Source and test files contain no comments. `scripts/checkComments.ts` parses every file with the TypeScript compiler and fails on any comment. ESLint runs with `noInlineConfig`, so disable directives are impossible.
- **Reason:** The owner wants meaning carried by names, types and tests. This overrides build spec section 14.
- **Alternatives:** One-line comments on exported functions, as the spec proposed.

## 2026-12-07. TypeScript 6.0 rather than 7.0

- **Decision:** Pin TypeScript to `~6.0.3`.
- **Reason:** typescript-eslint supports TypeScript below 6.1, and TypeScript 7's native compiler does not offer the JavaScript API that typescript-eslint and the comment checker use.
- **Alternatives:** TypeScript 7 with type-aware linting turned off. Revisit when typescript-eslint supports 7.

## 2026-12-07. Internal packages export TypeScript source

- **Decision:** `@coedit/protocol`, `@coedit/core` and `@coedit/test-utils` export `src/index.ts` directly, with `moduleResolution: bundler`. Only the extension and server are bundled, by esbuild.
- **Reason:** No build step or project references between packages, so a change in core is visible everywhere immediately.
- **Alternatives:** Compile each package with `tsc --build` and project references.

## 2026-12-07. Plain node:http for the relay's HTTP API

- **Decision:** The relay uses `node:http` with a small route table instead of a web framework.
- **Reason:** The API is small (build spec 6.2). Fewer dependencies, and full control over logging, because framework request logs would record invite tokens that appear in URLs.
- **Alternatives:** Fastify, Express.

## 2026-12-07. Server bundled as one ESM file

- **Decision:** esbuild bundles the relay, including zod, into `dist/main.js`. The Docker runtime image contains only that file.
- **Reason:** Small image, no runtime dependency install. Native `better-sqlite3` arrives at M6 and will be installed in the image as an external dependency then.
- **Alternatives:** Ship `node_modules` in the image.

## 2026-12-07. Extension tests through @vscode/test-cli with Mocha

- **Decision:** Integration tests run in a downloaded VS Code through `@vscode/test-cli`, with Mocha's BDD style. Unit tests everywhere else use Vitest.
- **Reason:** Code that imports vscode can only run inside the extension host, where the supported runner is Mocha.
- **Alternatives:** A Vitest runner inside the extension host, which has no official support.

## 2026-12-07. Minimum VS Code version 1.100

- **Decision:** `engines.vscode` is `^1.100.0`.
- **Reason:** Recent enough for the APIs the spec needs, and old enough to cover VS Code-based editors that lag behind, such as Cursor and VSCodium.
- **Alternatives:** Track the latest stable version.
