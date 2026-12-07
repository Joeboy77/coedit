# CoEdit Implementation Plan

This is the working plan for building CoEdit. It turns the two source documents into an ordered, checkable sequence of work with fixed quality gates.

| Source | Governs |
|---|---|
| `docs/prd.md` (from CoEdit_Executive_Summary_and_PRD.docx) | Product behaviour and requirement IDs |
| `docs/build-spec.md` (from CoEdit_Build_Spec_for_Claude_Code.docx) | Architecture and implementation |
| `plan.md` (this file) | Order of work, quality bar, progress |
| `DECISIONS.md` | Every design choice made along the way |

When the PRD and the build spec disagree on behaviour, the PRD wins and the conflict is logged. When they disagree on implementation, the build spec wins. When this plan deliberately departs from either, the departure is listed in section 3.

---

## 1. Ground rules

1. **Milestone order is strict.** A milestone starts only when the previous one meets its Definition of Done (section 6). No feature from a later milestone is built early. Unfinished work sits behind a flag in `features.ts`.
2. **Locked decisions stay locked.** The build spec's section 2 is not changed without the product owner's approval.
3. **Security rules are absolute.** No byte of a protected file leaves the host process. Only the host runs Git. The room key never reaches the server. Every network message is validated with zod.
4. **Tests are never weakened to pass.** Convergence, binding and must-never-leak tests are never skipped, loosened or marked flaky.
5. **Stop and ask** before adding a native Node module, adding telemetry, adding a network endpoint, changing the wire protocol after M3, or working around something in the spec that proves wrong.
6. **No comments in code.** See section 4.2.

---

## 2. Owner decisions

These need an answer from the product owner. Each has a default so work is never blocked, and a deadline after which changing it becomes expensive.

| ID | Question | Answer or default | Decide before |
|---|---|---|---|
| D1 | Build directly on Yjs, or on Eclipse Open Collaboration Tools (OCT)? | **Decided 2026-12-07:** build directly on Yjs | M1 |
| D2 | Final product name and VS Code publisher ID | **Name decided 2026-12-07:** CoEdit, identifier `coedit`. Publisher ID is decided when publishing is set up. Until then it is a placeholder in one constants module | M3 |
| D3 | Licence and business model | **Decided 2026-12-07:** fully open source under MIT | M0 |
| D4 | Who hosts the default relay, and where | **Decided 2026-12-07:** the CoEdit team hosts one region. Provider and region are chosen at deploy time, so the server ships as a portable Docker image | M12 |
| D5 | Keep-alive retention period | **Decided 2026-12-07:** 30 days | M6 |
| D6 | How do people identify themselves? | **Decided 2026-12-07:** no sign-in for anyone. See D10 | M3 |
| D7 | History recording on by default? | **Decided 2026-12-07:** on, with a visible indicator, host control and delete | M11 |
| D8 | Should files protected only by `.gitignore` appear to guests as placeholders? | **Decided 2026-12-07:** no. Placeholders show only for built-in, `.coeditignore` and setting rules. Gitignored files are hidden entirely | M4 |
| D9 | Node.js runtime version for the server | **Decided 2026-12-07:** Node 22 LTS | M0 |
| D10 | Identity model | **Decided 2026-12-07:** described in section 2.1 | M3 |

### 2.1 Identity model (D10)

The owner wants anyone with CoEdit installed to join from a link and an approval, with no sign-in.

- **No account is needed, for hosts or guests.** On first use CoEdit asks for a display name and a credit email, both prefilled from the user's git config.
- **A device key identifies each user.** CoEdit generates an Ed25519 key pair with libsodium and stores it in SecretStorage. The server authenticates a connection by challenge and signature, so there are no passwords or tokens to steal.
- **The invite link plus host approval is the access gate.** Host approval is always required and cannot be switched off.
- **GitHub sign-in is optional.** It adds a real avatar and a "verified" badge in join requests and the participants view. Avatars otherwise fall back to initials.
- **Git credit** uses the credit email the user entered.
- **Abuse limits** move to the server: rate limits on room creation and join requests per device key and per IP address.
- **Limitation:** a new machine is a new identity, because the key never leaves the device.

D8 was raised because the spec's defaults would list all of `node_modules` and build output as locked entries in every guest's explorer. Decided items are copied into DECISIONS.md at M0.

---

## 3. Departures from the source documents

| Topic | Source says | This plan does | Status |
|---|---|---|---|
| Code comments | Build spec section 14: a one-line comment on every exported function | No comments in code. Clear names and types carry the meaning | Decided by the owner |
| Node version | Build spec: Node 20 LTS or later | Node 22 LTS (D9) | Decided by the owner |
| Protected placeholders | Placeholders for every protected file | Placeholders only for explicit secret rules (D8) | Decided by the owner |
| Keep-alive editing while the host is away | Not addressed | Guests can only edit files whose shared document already exists on the server. Shown in the UI and logged in DECISIONS.md | Implemented at M6 as planned |
| MVP exit | Five internal teams for two weeks | M5 delivers the code and tags v0.1.0-rc. The v0.1.0 tag follows the team trial | Logged |
| Product name | Working name CoEdit, placeholder | CoEdit is the final name (D2) | Decided by the owner |
| Identity | Build spec locked decision: GitHub sign-in required, anonymous guests optional. PRD JN-1 requires GitHub sign-in | No sign-in for anyone. Device key plus display name, optional GitHub (D10) | Decided by the owner |
| Host approval | PRD IN-4: approval can be turned off per room. Setting `coedit.requireApproval` | Approval always required. The setting is removed | Follows from D10 |
| Anonymous guests | PRD JN-2 (P1) and setting `coedit.allowAnonymous` | Every user works without an account from M3. The setting is removed | Follows from D10 |
| PRD owner field | "[Your name]" | Joseph Acheampong, as in the build spec | Corrected in docs/ |

---

## 4. Engineering standards

### 4.1 Language and structure

- TypeScript with `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and `noImplicitOverride` on.
- No `any`. Network and file input enters as `unknown` and is narrowed with zod.
- One responsibility per module. A file over about 300 lines is a signal to split it.
- `packages/core` and `packages/protocol` never import `vscode` or Node-only APIs. A lint rule enforces this.
- Every `Disposable` is registered on `context.subscriptions` or a session-level store. Ending a session disposes everything it created.
- Anything that touches a document goes through a serial queue.
- No floating promises. Errors shown to users are in plain language. Technical detail goes to the `CoEdit` output channel through the redacting logger.

### 4.2 No comments

- Source files contain no comments: no line comments, no block comments, no JSDoc, no commented-out code.
- Meaning comes from names, types, small functions and tests. If code needs a comment to be understood, it is rewritten until it does not.
- The only exceptions are tool directives the compiler or linter requires to function, such as a shebang line. Lint-disable directives are avoided entirely. If one is unavoidable, the reason goes in DECISIONS.md.
- A CI check fails the build on any comment in `packages/**/src/**` and `packages/**/test/**`.
- Explanations that would have gone in comments go to DECISIONS.md, `docs/`, or test names.

### 4.3 Naming and style

- Files are `camelCase.ts`, matching the layout in build spec section 4.2.
- Types and classes are `PascalCase`. Functions and variables are `camelCase`. Constants that are part of the protocol are `SCREAMING_SNAKE_CASE`.
- Test names read as sentences that state the behaviour, for example `rejects fs-op paths that escape the scope`.
- Prettier formats everything. ESLint runs with type-aware rules.

### 4.4 Dependencies

- Each new dependency is justified in DECISIONS.md: why it is needed, its licence, and the alternatives.
- No native modules in the extension. The server may use `better-sqlite3`, as the spec allows.
- Versions are pinned through the lockfile. Renovate or a manual monthly review keeps them current.

### 4.5 Git workflow

- All work is committed and pushed directly to `main`, as the owner decided on 2026-12-07. Every push runs CI, and a red build is fixed before anything else.
- Conventional commits: `feat:`, `fix:`, `test:`, `refactor:`, `chore:`, `docs:`.
- A milestone is complete only after it passes its Definition of Done and a code review.
- Commit messages carry no Claude co-author or attribution lines.

---

## 5. Per-milestone workflow

1. Re-read the milestone's section in the build spec and the PRD requirements it names.
2. Write the milestone's test list first, as pending tests named for the acceptance criteria.
3. Implement in small, reviewable commits.
4. Record every significant choice in DECISIONS.md with date, decision, reason and alternatives.
5. Run the full test suite, lint, type check, comment check and build locally.
6. Run a code review of the milestone branch and fix what it finds.
7. Write a short demo note in `docs/milestones.md`: what works, how to see it, known limits.
8. Push to `main`, tag where the milestone says so, and tick the tracker in section 9.

---

## 6. Definition of Done for every milestone

- [ ] All tasks in the milestone are complete, with nothing deferred silently.
- [ ] All acceptance criteria are demonstrated.
- [ ] Required tests are written and pass. Coverage of `protocol` and `core` stays at or above 90 percent of lines.
- [ ] `pnpm build`, `pnpm test`, `pnpm lint`, `pnpm typecheck` and the comment check pass on Windows, macOS and Linux in CI.
- [ ] No comments in source or tests.
- [ ] DECISIONS.md and `docs/milestones.md` are updated.
- [ ] The milestone has been reviewed and pushed to `main`.

---

## 7. Milestones

Each milestone lists its goal, the PRD requirements it delivers, tasks, required tests and the acceptance gate.

### M0. Scaffold

**Goal:** a clean, fully tooled monorepo with an extension that activates and a server that answers health checks.

Tasks
- [x] `git init`, `.gitignore`, `.editorconfig`, `.nvmrc` with Node 22, MIT `LICENSE`.
- [x] pnpm workspace with `protocol`, `core`, `extension`, `server`, `test-utils`.
- [x] `tsconfig.base.json` with the strict options in 4.1 and project references.
- [x] ESLint with type-aware rules, `no-floating-promises`, `no-explicit-any`, and import boundaries that keep `vscode` out of `core` and `protocol`.
- [x] Comment check script and CI step (4.2).
- [x] Prettier, Vitest with coverage, esbuild bundles for the extension and server.
- [x] Extension that activates and shows an empty CoEdit sidebar.
- [x] Server with `GET /v1/health`, a Dockerfile and configuration loaded from environment variables through zod.
- [x] GitHub Actions matrix on Windows, macOS and Linux.
- [x] `CLAUDE.md`, `DECISIONS.md`, `docs/prd.md`, `docs/build-spec.md`, `docs/milestones.md`, `features.ts`.

Tests
- Server health endpoint returns 200.
- Configuration rejects invalid environment values.
- Extension activates in the Extension Development Host.

Gate
- CI is green on all three platforms. The extension runs in the Extension Development Host.

### M1. Single-file live sync on a local server

**Goal:** two VS Code windows edit one file together with no lost or duplicated text.
**PRD:** SY-1, SY-2, SY-3, SY-5.

Tasks
- [x] `protocol`: envelope encoding with lib0, protocol version constant, message types for sync-step1, sync-step2 and doc-update, zod schemas.
- [x] `protocol`: libsodium secretbox encryption with a random nonce per message, deflate above 512 bytes.
- [x] `core`: RoomClient with connect, send and receive. DocRegistry for room and file docs. Update batching every 30 to 50 ms with `Y.mergeUpdates`.
- [x] `server`: in-memory rooms and routing of ciphertext only. No auth yet.
- [x] `extension`: share one file, join by pasting room ID and key.
- [x] `extension`: DocumentBinding in both directions, serial apply queue, echo suppression, drift guard with fast-diff resync and a drift counter.
- [x] `test-utils`: headless fake clients and a fake document model.

Tests
- Envelope and crypto round-trips, including tampered ciphertext and wrong keys.
- Delta to WorkspaceEdit conversion.
- Binding tests with interleaved local and remote edits, multi-cursor edits and a pending apply.
- Convergence fuzzing with 3 to 5 clients, emoji, CRLF and multi-byte text, across thousands of seeds in CI.

Gate
- Two windows edit simultaneously with no lost or duplicated text.
- Fuzz and binding suites pass.

### M2. Presence

**Goal:** everyone sees who is where, and cursors stay correct while others type.
**PRD:** PR-1, PR-2, PR-3, PR-5, FL-1.

Tasks
- [x] Awareness state as in build spec 5.3, with relative positions, throttled to one broadcast per 80 ms.
- [x] Deterministic colours from a 12-colour palette that keeps contrast in light and dark themes.
- [x] Cursor and selection decorations per participant, with a name label while typing.
- [x] Participants view with avatar, name, role, current file and status.
- [x] Status bar item with participant count and connection state.
- [x] Jump to participant.

Tests
- Relative positions stay correct under concurrent inserts above the cursor.
- Colour assignment is stable and distinct.
- Awareness throttling.

Gate
- Cursors stay correctly placed while others type above them.

### M3. Identity, invite links, approval and roles

**Goal:** clicking an invite link opens VS Code and, after host approval, joins the room.
**PRD:** IN-1 to IN-4, JN-1 to JN-4 as revised by D10, PM-1, PM-3, PM-4.

Tasks
- [x] First-run profile: display name and credit email, prefilled from git config.
- [x] Device key pair in SecretStorage, and server auth by challenge and signature issuing a short-lived session token.
- [x] Optional GitHub sign-in through VS Code authentication, adding avatar and a verified badge.
- [x] Room creation, invite tokens and the rest of the HTTP API in build spec 6.2.
- [x] Landing page that forwards the fragment client-side only, and a URI handler.
- [x] Room key stored in SecretStorage only.
- [x] Join request showing name, avatar or initials and verified state. Host approval with role is mandatory. Decline, leave and removal.
- [x] Viewer enforcement on the server, on clients and through read-only file permissions.
- [x] Rate limits per device key and IP for room creation and join requests, message size cap and participant cap.
- [x] Freeze protocol v1. Later changes need owner approval.

Tests
- Server auth with valid, forged and replayed signatures. Room lifecycle, role enforcement and rate limits with supertest and ws.
- No join is ever admitted without host approval.
- The key never appears in any request, log or server store.
- Viewer updates are dropped by the server and ignored by clients.

Gate
- An invite link joins a second machine after approval.
- Viewers cannot change any file.

### M4. Folder and workspace sharing with protection

**Goal:** a guest sees and edits a whole project, and protected files never leave the host.
**PRD:** SH-1 to SH-3, SH-5, SH-7, SY-4, SC-1 to SC-6, PS-6, GT-1.

Tasks
- [x] Manifest in the room doc, built and owned by the host.
- [x] CoEditFileSystemProvider for `coedit://` URIs, with workspace folder handling and session restore after a reload.
- [x] Lazy file docs, doc-open and blob-read. Binary and oversized files read-only.
- [x] fs-op handling with path normalisation, traversal rejection, scope and protection checks.
- [x] Host autosave and saving on request.
- [x] Watcher for external changes on the host, applied as host transactions.
- [x] Protection rules from built-in defaults, `.gitignore`, `.coeditignore` and settings, with the D8 placeholder behaviour.
- [x] Share preview showing scope, file count and withheld files.
- [x] Redacting logger for every log path.

Tests
- One must-never-leak test per enforcement point: manifest, doc-open, blob-read, fs-op, run output, history, keep-alive upload, error messages and logs. Each asserts that a secret marker string never appears.
- Protection matching, including negation.
- Create, rename and delete sync.

Gate
- A guest edits a whole project, and file operations sync.
- The must-never-leak suite passes for every enforcement point.

### M5. Resilience. MVP complete

**Goal:** network drops lose no edits.
**PRD:** NW-1, PS-1, PS-2.

Tasks
- [x] Reconnection with exponential backoff and jitter, then sync-step1 for every open doc.
- [x] Pending updates persisted so they survive a window reload.
- [x] Host grace period, read-only banner while the host is away, room close after the grace period.
- [x] Ping every 15 seconds with round-trip time shown.

Tests
- Fuzzing with random disconnects and reconnects.
- A 60-second network loss on each side loses no edits.

Gate
- All MVP requirements in the PRD release plan are met. Tag `v0.1.0-rc`, then `v0.1.0` after the internal team trial.

### M6. Keep-alive rooms

**Goal:** guests keep editing while the host is offline, and the host merges safely on return.
**PRD:** PS-3, PS-4, PS-5, PS-7.

Tasks
- [x] SQLite storage for encrypted snapshots and update logs, with snapshot compaction. Postgres as well, for the owner's Neon deployment.
- [x] Encrypted upload from clients, editing while the host is away, joins paused until the host returns.
- [x] Host return: merge stored state, reconcile with disk against the last synced snapshot, show a change summary with per-file diffs, write only after approval.
- [x] End room and delete stored data. Retention cleanup per D5.

Tests
- Storage, compaction and retention.
- Three-way reconciliation when the disk also changed.
- Protected files never reach keep-alive storage.

Gate
- Guests edit for an hour with the host offline. The host pulls changes locally, approves, and both sets of changes reach the disk.

### M7. Git co-author credit

**Goal:** every contributor is credited in the host's commits.
**PRD:** GT-2, GT-3, GT-4, GT-6.

Tasks
- [x] Attribution ledger mapping Yjs client IDs to users per file.
- [x] Built-in Git extension API integration and Co-authored-by trailers without duplicates.
- [x] Email resolution order from build spec 8.8.
- [x] Ledger reset for committed files.

Tests
- Trailer formatting and deduplication.
- Ledger accuracy across a three-person session.

Gate
- A host commit after a three-person session credits exactly the guests who changed the staged files.

### M8. Run commands and masking

**Goal:** guests run the app on the host without seeing secrets.
**PRD:** RN-1 to RN-4, PM-2, SC-7, SC-8.

Tasks
- [x] Run definitions from package.json scripts, tasks, launch configurations and settings. Host-only editing.
- [x] Separate run permission, host confirmation, and the plain-language warning.
- [x] Spawn on the host and stream output to a read-only Pseudoterminal for guests.
- [x] Redactor with chunk-boundary handling.

Tests
- Redactor with secrets split across chunks and across streams.
- Guests cannot send arbitrary command strings.

Gate
- A guest runs `npm start`, the app uses the host's `.env`, and a deliberately printed secret appears masked.

### M9. Per-user undo

**Goal:** Ctrl+Z only ever reverses the presser's own changes.

Tasks
- [x] Y.UndoManager per binding with its own origin.
- [x] Context key and keybindings for shared editors, and the fallback setting.

Tests
- Two simulated typists in one file, with undo and redo by each.

Gate
- With two people typing in the same file, undo only reverses the presser's changes.

### M10. Follow mode, comments, scope changes and link expiry

**PRD:** FL-2, FL-3, CM-1, CM-2, SH-4, SH-6, IN-5.

Tasks
- [ ] Continuous follow and bring everyone here.
- [ ] Comment threads anchored by relative positions.
- [ ] Adding and removing scope during a session, and sharing a hand-picked set of files.
- [x] Invite expiry and revocation.

Gate
- Every listed requirement is demonstrable. Tag `v0.5.0` (Beta).

### M11. History replay and contribution stats

**PRD:** HI-1 to HI-4.

Tasks
- [ ] Append-only history log on the host.
- [ ] History panel with a timeline slider and author colouring.
- [ ] Per-user contribution summary, recording indicator, delete history.

Gate
- Replaying a recorded session reproduces every intermediate state exactly.

### M12. v1.0 hardening

**PRD:** NW-2 to NW-4, RN-5, PR-4, PR-6, SY-6, LT-4, and all non-functional targets.

Tasks
- [ ] Low-data mode and connection quality indicator.
- [ ] Port sharing.
- [ ] File badges and recent-change tint.
- [ ] Performance work against the targets in section 8.
- [ ] Choose the hosting provider and region (D4), and the publisher ID (D2).
- [ ] Deploy the hosted relay and set it as the `coedit.serverUrl` default.
- [ ] User documentation, Marketplace and Open VSX publishing.

Gate
- All non-functional targets are met. Published to both marketplaces. Tag `v1.0.0`.

---

## 8. Testing and performance targets

| Kind | Where | Runs |
|---|---|---|
| Unit | `protocol`, `core`, `server` | Every push |
| Convergence fuzzing | `test-utils` with fast-check | Every push with a short seed count, nightly with thousands |
| Binding tests | `extension` against a fake document model | Every push |
| Must-never-leak suite | `server` in-process with headless clients | Every push, from M4 |
| Extension integration | `@vscode/test-electron` | Every push, from M1 |
| Performance benchmarks | `test-utils` | Nightly, from M5 |

| Target | Value |
|---|---|
| Edit latency, same region, median | Under 150 ms |
| Edit latency, cross region, 95th percentile | Under 500 ms |
| Participants per room | 25 |
| Files in scope | 20,000 |
| Active editors in one file without lag | 10 |
| Low-data mode bandwidth per active editor | Under 5 KB/s |
| Extension activation | Under 500 ms |

---

## 9. Progress tracker

| Milestone | Status | Tag |
|---|---|---|
| M0 Scaffold | Complete. Merged to `main` on 2026-12-07 | |
| M1 Single-file sync | Complete on 2026-12-07 | |
| M2 Presence | Complete on 2026-12-07 | |
| M3 Identity and invites | Complete on 2026-12-07. Protocol v1 frozen | |
| M4 Workspace sharing and protection | Complete on 2026-12-07. File messages added to protocol v1 with owner approval | |
| M5 Resilience | Complete on 2026-12-07 | v0.1.0 |
| M6 Keep-alive rooms | Complete on 2026-12-07. Store messages added to protocol v1 with owner approval | |
| M7 Git co-author credit | Complete on 2026-12-07. Room document `users` map added to protocol v1 with owner approval | |
| M8 Run commands and masking | Complete on 2026-12-07. Run messages added to protocol v1 and run permission enforced by the host, both with owner approval | |
| M9 Per-user undo | Complete on 2026-12-07 | |
| M10 Follow, comments, scope, expiry | In progress | v0.5.0 |
| M11 History replay | Not started | |
| M12 v1.0 hardening | Not started | v1.0.0 |
