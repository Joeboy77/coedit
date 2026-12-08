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

## M2. Presence

**What works**

- Each participant has a colour that every client agrees on. Their cursor shows as a thin bar and their selection as a tinted background in the shared file. A name label appears next to the cursor while they are typing and fades three seconds later.
- Cursors are stored as Yjs relative positions, so they stay in place while others type above them.
- The Participants view lists everyone with their colour, role, whether they are in the shared file, and whether they are typing. Clicking a participant jumps to their cursor. "CoEdit: Jump to Participant…" does the same from the command palette.
- The status bar shows "CoEdit: N", which opens the Participants view.
- The display name comes from the `coedit.displayName` setting, Git `user.name`, or the system user name.
- Presence updates are throttled to one every 80 ms and are checked so no participant can move or remove another's cursor.

**How to see it**

1. Start a relay and two Extension Development Host windows as for M1.
2. Share a file in one window and join from the other.
3. Move the cursor or select text in one window and watch it appear in the other. Type above the other person's cursor and watch it stay in place.

**Evidence**

| Check | Result |
|---|---|
| Unit and fuzz tests | 284 passing, 97.8% line coverage |
| Presence tests in core | ownership checks, throttling, first-contact exchange, leave handling |
| Relative positions | unit test pins a cursor staying put under an insert above it |
| Integration tests in VS Code 1.149 | 9 passing, including participants list, cursor exchange, jump and status bar |

**Known limits**

- Avatars arrive with optional GitHub linking in M3. Until then the colour dot stands in.
- The status bar shows only the participant count. Reconnecting and offline states arrive with M5.
- Presence covers the one shared file. Following and visible-range use arrive in M10.

## M3. Identity, invite links, approval and roles

**What works**

- No sign-in is needed. On first use CoEdit asks for a display name and a credit email, both prefilled from Git. Each device gets an Ed25519 key in SecretStorage and signs in to the relay by signing a challenge.
- "Share with CoEdit" creates a room on the relay and copies an invite link such as `https://relay/j/<room>?i=<invite>#k=<key>`. The key stays in the fragment, so the server never sees it.
- Opening the link shows a small page that opens VS Code. CoEdit asks before using a server other than the configured one, then waits for the host.
- The host sees "Ada (not verified) wants to join" with Allow Editing, Allow Viewing and Decline. Nobody gets in without the host.
- Viewers get a read-only file. The host can change roles or remove people from the Participants view, and removed people cannot rejoin with the same link.
- "CoEdit: Link GitHub Account" adds a verified badge and avatar, checked by the server.
- The relay rate limits sign-ins, room creation and join requests, and caps message size and participants.
- The protocol is frozen as v1 in `docs/protocol-v1.md`.

**How to see it**

1. Run `pnpm build`, then `pnpm --filter @coedit/server dev`.
2. Start two Extension Development Host windows.
3. Share a file in the first window and open the copied link in a browser, or paste it into "CoEdit: Join Session from Invite Link…" in the second.
4. Approve the request in the first window, as an editor or a viewer.

**Evidence**

| Check | Result |
|---|---|
| Unit, property and fuzz tests | 424 passing, 96.4% line coverage |
| Relay tests | Auth with valid, forged, replayed and cross-server signatures. Room lifecycle, approval, roles, removal and rate limits over HTTP and WebSocket |
| Integration tests in VS Code 1.149 | 13 passing. Approval, decline, removal, viewer read-only and promotion, both directions of editing, and a check that the room key is in no request or log |

**Known limits**

- The second participant in automated tests is a headless client on the same machine. Joining from a second machine through the landing page was not automated.
- VS Code notifications cannot show images, so the approval prompt shows the name and GitHub login, and the avatar appears in the Participants view.
- Rooms live in memory on one relay process. Keep-alive storage arrives in M6.


## M4. Folder and workspace sharing with protection (2026-12-07)

**What works**

- "Share with CoEdit" works on a file or a folder, and "CoEdit: Share Folder…" shares a workspace folder. Before the session starts, a preview shows how many files and folders will be shared and lists every protected path that stays on the host.
- Guests get the shared folder in the Explorer as `coedit://<room>/`. Files load when opened. Images and other binary files open read-only. Guests can create, rename and delete files and folders, and every change is checked and carried out by the host.
- Secrets never leave the host. `.env` files, keys, credentials and other built-in patterns, `.coeditignore` and the `coedit.protectedPatterns` setting make placeholders that guests can see but not open. Files ignored by `.gitignore` are hidden completely (D8). A guest change to a rule file waits for the host's approval.
- Guest edits are saved on the host 1.5 seconds after typing stops, and on every guest save. Changes on the host's disk, such as a `git checkout`, reach guests live.
- If adding the workspace folder reloads the window, CoEdit rejoins the session on its own.
- Logs and error messages are redacted.

**How to see it**

1. Run `pnpm build`, then `pnpm --filter @coedit/server dev`.
2. In one Extension Development Host, open a project with a `.env` file and run "CoEdit: Share Folder…". Read the preview, then start the session.
3. Join from a second window. The window may reload once to add the folder.
4. Open files, create and rename some, and try to open `.env` from the guest.

**Evidence**

| Check | Result |
|---|---|
| Unit, property and fuzz tests | 511 passing, including path normalisation, protection rules with negation, scanning, file messages, redaction and restore |
| Integration tests in VS Code 1.149 | 20 passing. A real folder with planted secrets shared to a headless guest: manifest, `doc-open`, `blob-read`, twelve refused file operations, rule-file approval, viewer refusal, symbolic links pointing outside the folder, autosave, outside changes, and a marker check on everything the guest received and on both logs. A VS Code guest browses, reads, writes, renames and deletes through a headless host |

**Known limits**

- When another participant renames a file you have open, your tab shows the old path as deleted. Reopen the file from the Explorer.
- Rule changes made on the host's own disk apply at once. Only guest changes wait for approval.
- The share preview counts files but does not open them. A folder over 20,000 entries is shared in part, and the preview says so.

## M5. Resilience (2026-12-07)

**What works**

- Dropped connections recover on their own. CoEdit waits 0.5 seconds, then up to 30 seconds with jitter, gets a fresh token and rejoins without asking the host again. Edits typed while offline reach everyone when the link is back.
- The status bar shows the state: `CoEdit: 3` when connected, a spinning icon while reconnecting, and a disconnected icon when the host is away. The tooltip and the participants view show your round-trip time.
- When the host drops, guests see a warning and shared files become read-only. If the host returns within 5 minutes, editing resumes. Otherwise the session ends and guests are told why.
- Edits made while offline are kept on disk, so they survive a window reload.
- The relay pings every connection every 15 seconds and closes the ones that stopped answering.

**How to see it**

1. Run `pnpm build`, then `pnpm --filter @coedit/server dev`.
2. Share a file from one Extension Development Host and join from a second.
3. Stop the relay, type in the guest window, and start the relay again. The status bar spins, then the edits appear on the host.
4. Turn off the host's network. The guest's files turn read-only. Turn it back on within 5 minutes and editing resumes.

**Evidence**

| Check | Result |
|---|---|
| Unit, property and fuzz tests | 549 passing. They cover backoff and jitter, which close codes are retried, token refresh, stale sockets, missed pongs, resync, the router grace period, relay heartbeats, connection status and pending edits on disk |
| Resilience fuzzing | 400 runs of 3 to 5 headless clients with random edits, dropped links and outages, all converging. A 60-second outage on the guest side and on the host side loses no edits, and the room closes with `hostOffline` after the grace period |
| Integration tests in VS Code 1.149 | 22 passing. A VS Code guest keeps typing while the relay drops every connection and its edits reach the host. Its files become read-only while the host is away and editable when the host returns, and the session ends after the grace period |

**Known limits**

- Round-trip times are shown only to their owner.
- A guest who reloads during an outage gets their pending edits back only if the session is restored. If the session has ended, the stored edits are deleted.

## M6. Keep-alive rooms (2026-12-07)

**What works**

- The host can keep a room alive with `CoEdit: Keep This Room Alive (On/Off)` or the `coedit.keepAliveDefault` setting. The relay then stores the encrypted edits it already routes, in Postgres when `DATABASE_URL` is set and in SQLite otherwise. It cannot read them.
- When the host leaves a kept room, guests keep editing. Files they have open stay editable, and files the server stored open from the store. Creating, renaming or deleting files waits for the host, with a clear message. New guests wait for the host too.
- When the host opens the folder again, CoEdit offers to resume. It rebuilds every file from the stored history, adds anything the host changed on disk in the meantime, and shows a summary such as "Kofi and Ama made 37 changes in 5 files while you were away", with per-file diffs. Nothing reaches the disk until the host applies it. Cancel leaves the room running and the disk untouched.
- Ending a kept room deletes everything the server stored. Rooms nobody touches for 30 days are deleted automatically. Each room is capped at 256 MB, and clients compact the history as they go.

**How to see it**

1. Run `pnpm build`, then `pnpm --filter @coedit/server dev` with `DB_PATH` set, or with `DATABASE_URL` pointing at Postgres.
2. Share a folder from one Extension Development Host, run `CoEdit: Keep This Room Alive (On/Off)`, and join from a second window.
3. In the host window run `CoEdit: End Session` and choose Leave It Running. Keep typing in the guest window.
4. Change one of the shared files on the host's disk, for example with `git pull`.
5. Reopen the folder in the host window and choose Resume Hosting. Review the changes, apply them, and check that the guest's edits and your own are both on disk.

**Evidence**

| Check | Result |
|---|---|
| Unit, property and fuzz tests | 613 passing. They cover both storage backends, compaction ordering, quotas, retention, restarts, chunked reads, the stored-document client, the Yjs return merge, kept-room records and the review text |
| Keep-alive storage on Postgres | The storage contract passes against Postgres 16 in CI and locally |
| Headless keep-alive | Two guests make 3,600 edits over a simulated hour with compaction while the host is away. The host rebuilds from the store and every copy matches, with no duplicated text |
| Integration tests in VS Code 1.149 | 25 passing. A guest keeps editing while the VS Code host is away. The host changes the same file on disk, resumes, approves, and both sets of changes are on disk and with the guest. Cancelling changes nothing. A VS Code guest edits and opens stored files while the host is away. No stored envelope decrypts to protected content |

**Known limits**

- Guests cannot create, rename or delete files while the host is away, because only the host's computer has the disk.
- A file the host never opened during the session has no stored copy, so guests cannot open it while the host is away.
- If the host's editor holds unsaved text from before they left, that text counts as the host's version during the merge.

## M7. Git co-author credit (2026-12-07)

**What works**

- The host's CoEdit records who changed each shared file. It uses the relay-checked sender of each edit, so one guest cannot claim another's work. The record survives the session ending and VS Code restarting.
- When the host stages files in Source Control, the commit message gets one `Co-authored-by: Name <email>` line for each collaborator who changed them. Lines update as files are staged and unstaged. The host can delete any line, and CoEdit will not add it back before the next commit.
- Guests choose their credit email in `CoEdit: Edit Profile`. Without one, the host uses their public GitHub email or GitHub noreply address. A guest with no email is skipped with a hint.
- After a commit, credit for the committed files is cleared. Checkouts and resets keep it.
- Changes on the host's disk, such as a checkout, pull or formatter run, still reach guests, as they have since M4.

**How to see it**

1. Share a folder that is a Git repository, and join from two other windows with different display names and credit emails.
2. Have each guest change a different file. Wait for the host to save.
3. In the host window, stage only the first guest's file. The commit message shows that guest's `Co-authored-by` line and not the other's.
4. Commit. Staging the second guest's file now shows only the second guest.

**Evidence**

| Check | Result |
|---|---|
| Unit, property and fuzz tests | 627 passing. They cover credit storage, sender attribution, edits relayed by another guest, the ledger's saved form, the email order with GitHub lookups, and trailer formatting, deduplication and removals |
| Integration tests in VS Code 1.149 | 26 passing. In a three-person session with a real Git repository, staging one file credits exactly the guest who changed it. The commit carries the trailer, and the ledger then forgets that file but keeps the other |

**Known limits**

- Other participants can read the credit emails in a room.
- A guest who joined, edited and left before the host restarted VS Code is still credited, because the record keeps their name and email. If they change their email later, the old one is used until they edit again.

## M8. Run commands and masking (2026-12-07)

**What works**

- The host offers its `package.json` scripts, shell and process tasks, node launch configurations and `coedit.runCommands` to the room. They update when those change. Only the host defines them.
- Guests run nothing until the host allows it, from the participant's menu or `CoEdit: Allow Running Commands`. A warning says plainly that someone who can edit and run code could print secrets. The first time each guest runs each command, the host answers Allow, Always Allow This Session or Deny.
- `CoEdit: Run Shared Command…` runs on the host's computer, in the shared folder, with the host's environment. Everyone sees the output live in a read-only terminal named after the command. Ctrl+C in it, or `CoEdit: Stop Shared Command…`, stops the whole process tree.
- Secret values from protected files, and the host's environment values they name, appear as `••••[NAME]`, even when printed in pieces or URL-encoded.

**How to see it**

1. Share a folder with a `.env` holding `API_KEY=sk_live_example1234` and a `start` script that prints `process.env.API_KEY` or reads `.env`.
2. Join from a second window as an editor. The host allows them to run commands from the participant's menu.
3. In the guest window, run `CoEdit: Run Shared Command…` and pick the start script. The host answers Allow.
4. Both windows show the output, with the key as `••••[API_KEY]`.

**Evidence**

| Check | Result |
|---|---|
| Unit, property and fuzz tests | 682 passing. Property tests show that any split of the output into chunks, with any pauses, gives exactly the one-shot mask and never shows a secret, and that interleaved streams stay independent. Other tests cover command parsing, schemas that refuse command strings, host confirmation, revoking while a prompt is open, forged run maps, and real processes printing secrets in pieces |
| Integration tests in VS Code 1.149 | 27 passing. A guest without permission is refused without the host being asked. Once allowed, the guest runs `npm start`, the app reads the host's `.env`, and the secret arrives masked as `••••[API_KEY]`, plain and URL-encoded |

**Known limits**

- Masking is not a security boundary. Code can transform a secret before printing it.
- Guests who join during a run see output from that point on.
- Guest terminals are read-only, apart from Ctrl+C. Interactive shared terminals are P2.
- Processes are stopped when the session ends. If VS Code itself crashes, processes it started may keep running.

## M9. Per-user undo (2026-12-07)

**What works**

- In a shared file, Ctrl+Z (Cmd+Z on macOS) undoes only your own changes. Text other people typed stays, even when they typed in between or around your change. Ctrl+Y and Ctrl+Shift+Z redo.
- Undo works the same for the host and for guests. Everyone sees the undone text disappear, and your cursor moves to where the change was.
- Typing within half a second is undone together. When you have nothing left to undo, the key does nothing.
- `coedit.perUserUndo` turns this off and brings back VS Code's normal undo.

**How to see it**

1. Share a file and join from a second window as an editor.
2. Type a line in each window.
3. Press Ctrl+Z in either window. Only that window's line disappears, in both windows. Ctrl+Shift+Z brings it back.

**Evidence**

| Check | Result |
|---|---|
| Unit, property and fuzz tests | 687 passing. Two typists in one document undo and redo their own work, deletions inside someone else's words come back, typing is grouped by the capture window, and a property test shows that when one person undoes everything, exactly their text is removed and everyone else's stays |
| Integration tests in VS Code 1.149 | 29 passing. A VS Code guest and a VS Code host each type alongside a headless partner in the same file, undo and redo, and only their own line changes, on both sides |

**Known limits**

- Undo history starts when you open the file and ends when you close it.
- VS Code's Edit menu still uses its own undo. Only the keyboard shortcuts are per user.
- The keep-alive suite failed once locally with a kept room missing after the host stepped away. See DECISIONS.md.

## M10. Follow mode, comments, scope changes and link expiry (2026-12-08)

**What works**

- Invite links expire after 1 hour, 24 hours, 7 days or never (`coedit.inviteExpiry`, 7 days by default). The host makes fresh links with `CoEdit: New Invite Link…` and revokes any of them with `CoEdit: Revoke Invite Link…`. A revoked or expired link keeps newcomers out, and people already approved stay until the host removes them.
- Follow a participant from the eye button in the participants view. Your editor opens their file and scrolls with them until you type, click, scroll or switch editors, or they leave. A status bar item shows who you follow, and everyone sees who follows whom.
- The host can bring everyone here: every participant starts following the host until they move.
- Comment on any line or selection of a shared file. Threads stay attached to their code as anyone edits, viewers can comment and reply, and threads can be resolved, reopened and deleted by the people allowed to.
- Share a hand-picked set of files and folders by selecting them in the Explorer, and add or remove files and folders while hosting. Guests see the change at once, and nothing outside the scope reaches them.

**How to see it**

1. Select two files and a folder in the Explorer, choose "Share with CoEdit", and join from a second window.
2. Right-click another folder and choose "Add to Shared Session". It appears for the guest. Remove it again with "Stop Sharing with Session".
3. In the guest window, click the eye next to the host and scroll around in the host window. Type in the guest window to stop.
4. Click "Bring Everyone Here" in the host's participants view. The guest jumps to the host.
5. Click the + in the gutter of a shared file, write a comment, and reply from the other window. Add lines above it and watch the thread move.
6. Run `CoEdit: Revoke Invite Link…`, revoke the link, and try to join from a third window with it.

**Evidence**

| Check | Result |
|---|---|
| Unit, property and fuzz tests | 716 passing. Comment permissions and limits, the host and guest comment services, scope edits including a property test that an added path is in scope and a removed path is not, the scanner with picked folders and exclusions, invite expiry and revocation, follow stop rules, and the kept-room store with stale storage reads |
| Integration tests in VS Code 1.149 | 37 passing, four full runs in a row. A host makes a one-hour link, revokes the old one, a newcomer is refused while an approved guest reconnects; a host follows a guest across files and scrolling and stops on typing; a VS Code guest is brought to line 150 of the host's file; threads move with inserted lines, viewers reply but cannot resolve others' threads, and a guest's direct deletion is reverted; picked and excluded scopes change for a guest during a session |

**Known limits**

- Only paths inside the folder the session started from can be added to its scope.
- Comments appear in files that are open or loaded for you. Threads on other files show when you open them.
- Guests cannot create, rename or delete files in a hand-picked share.
