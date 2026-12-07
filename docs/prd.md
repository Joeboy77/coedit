# CoEdit

Real-time collaborative editing for VS Code — Executive Summary and Product Requirements Document

**Working name:** CoEdit (placeholder; final name to be decided)

**Document status:** Draft v0.1

**Date:** December 2026

**Product owner:** Joseph Acheampong

**Companion document:** CoEdit — Build Specification for Claude Code

## Contents

- Part A — Executive Summary
- Part B — Product Requirements Document (PRD): purpose and scope, goals, personas, key concepts, user journeys, functional requirements, permissions, non-functional requirements, UX, release plan, metrics, risks, open questions

## Part A — Executive Summary

### The problem

Software teams collaborate on code in two ways today. The first is asynchronous: branches, pull requests and review comments. It is reliable but slow when two people simply want to work on the same code together right now. The second is live sessions such as Microsoft Live Share, which let a host invite others into their editor. Live sessions work well, but they leave clear gaps for production teams:

- **The work disappears when the host leaves.** In host-based tools the shared content lives only on the host’s machine and becomes unavailable as soon as the host ends the session.
- **Secrets are an all-or-nothing choice.** Teams either expose `.env` files and keys to every collaborator or hide them entirely, which often means collaborators cannot run the app.
- **Git does not know who did the work.** Only the host commits, so collaborators’ contributions vanish from the project history.
- **Vendor lock-in.** The leading tool is proprietary and runs through the vendor’s cloud relay; teams that need to self-host have few mature options.
- **Unreliable networks break sessions.** Dropped connections end or stall sessions, a real cost for teams on mobile data or unstable broadband.

### The product

CoEdit is a VS Code extension that brings Google Docs-style co-editing to code. A developer chooses what to share — a single file, a selection of files, a folder or the whole project. CoEdit generates a link. The collaborator opens the link in VS Code, the host accepts them, and from then on everyone edits together. Changes sync automatically and instantly, and every participant appears with their name, avatar and colour, so everyone can see who is working where and what they are changing.

### What makes CoEdit different

| **Differentiator** | **What it means for the team** |
|---|---|
| Hybrid persistence | Sessions are host-based by default (private, simple). The host can switch on “Keep this room alive”, and an encrypted copy is stored on the server so collaborators can keep working while the host is offline. The host’s disk is updated when they return, after they approve. |
| Hidden-but-usable secrets | `.env` files, keys and other protected files never leave the host’s machine, yet the app still runs for everyone because code executes on the host. Secret values are masked in shared output. |
| Host-owned Git with full credit | Only the host commits and pushes, using the host’s credentials. CoEdit records who changed what and adds `Co-authored-by` lines automatically, so every collaborator is credited in Git history. |
| History replay and contribution insight | A timeline replays how the code was written, coloured by author, with per-person contribution summaries. Useful for code review, handovers and understanding a session after the fact. |
| Built for unreliable networks | Offline-tolerant editing that merges cleanly on reconnect, low-data mode, and automatic recovery from dropped connections. |
| Open and self-hostable | End-to-end encrypted: the relay server cannot read code. Teams can use a hosted server or run their own. |

### Who it is for

- **Product and engineering teams** pairing, mob programming, debugging incidents together or reviewing changes live.
- **Agencies and consultancies** collaborating with client developers without handing over repository access or production secrets.
- **Distributed and remote teams** working across locations and network conditions.
- **Open-source maintainers** pairing with contributors.

CoEdit is built for production use. Classroom and education features are explicitly out of scope.

### Market landscape

| **Tool** | **Model** | **Notes** |
|---|---|---|
| Microsoft Live Share | Proprietary, free | Market leader. Host-based: content stays on the host and is unavailable once the session ends. Hides `.gitignore`d files from guests by default. Uses Microsoft’s relay service. |
| CodeTogether | Commercial | Supports several IDEs; offers an on-premises option. |
| Eclipse Open Collaboration Tools (OCT) | Open source (MIT) | VS Code and Theia extensions, self-hostable server, end-to-end encryption, built on the Yjs CRDT library. A strong candidate foundation for CoEdit. |
| Ethersync | Open source (AGPL-3.0) | Peer-to-peer and local-first, editor-agnostic. Still in active development. |
| CoEdit (proposed) | To be decided | Hybrid persistence, hidden-but-usable secrets, Git attribution, history replay, low-bandwidth resilience, self-hostable. |

### How it works (in brief)

Each shared file is represented as a CRDT (conflict-free replicated data type) document using the Yjs library, so simultaneous edits from several people merge automatically without conflicts. Participants connect through a relay server, and all content is encrypted end-to-end with a key carried inside the invite link, so the server only routes data it cannot read. The host’s machine stays the authority for the real files on disk, Git and running code. Guests see the shared project through a virtual file system that the extension provides.

### Build approach

- **Language and platform:** TypeScript, the VS Code Extension API, Node.js relay server.
- **Sync engine:** Yjs (mature, widely used CRDT library). Do not build a custom sync algorithm.
- **Foundation decision:** evaluate forking or extending Eclipse OCT (MIT licence, already Yjs-based) against building our own extension on Yjs. Recommendation: run a two-week technical spike on OCT before committing.
- **Development:** the companion build specification is written so that Claude Code can implement the product milestone by milestone.

### Roadmap

| **Phase** | **Scope** | **Indicative timing*** |
|---|---|---|
| MVP (v0.1) | Share file/folder/project, invite link, host approval, live sync, cursors with names and avatars, view/edit roles, protected files hidden, reconnect after drops | 6–8 weeks |
| Beta (v0.5) | Keep-alive rooms, Git co-author credit, run commands on host with secret masking, follow mode, per-user undo | +2–3 months |
| v1.0 | Comments, history replay and contribution stats, low-data mode, port sharing, hardening, public release | +2–3 months |
| v1.x | Browser join, section locks, AI participant, team administration and single sign-on | Ongoing |

*Timing estimates assume two experienced TypeScript developers using AI-assisted development; they are planning estimates, not commitments.

### Key risks

- **Undo behaviour.** VS Code does not let extensions control its undo stack, so by default one person’s Ctrl+Z can undo another’s typing. Mitigation: CoEdit-specific undo that only reverses your own changes (planned for Beta).
- **Secrets can still leak through running code.** Anyone allowed to edit and run code can write code that prints a secret. Mitigation: “run” is a separate permission from “edit”, output masking, host confirmation, and clear guidance to use development secrets.
- **VS Code API limits.** Some behaviours (shared terminals, deep debugger sharing) are hard to do well through the public API. Mitigation: keep them out of the MVP and scope them carefully.
- **Operating a relay server.** Hosting, uptime and cost. Mitigation: simple stateless relay, self-hosting option, storage only for keep-alive rooms.

### Decisions needed now

- Approve the product scope and MVP definition in Part B.
- Choose the foundation: OCT-based or built directly on Yjs (after the spike).
- Choose the licence and business model (open source, open core or commercial).
- Confirm the product name and publisher identity for the VS Code Marketplace and Open VSX.
- Decide who hosts the default relay server.

## Part B — Product Requirements Document

### 1. Purpose and scope

This PRD defines what CoEdit must do and how well. It is the reference for design, engineering and testing. Technical design lives in the companion build specification. Where the two disagree, this PRD governs product behaviour and the build specification governs implementation.

### 2. Goals and non-goals

#### Goals

- Make live co-editing in VS Code feel as natural as editing a Google Doc: share, accept, type, see everyone.
- Let teams share exactly what they intend — one file up to a whole project — and nothing more.
- Keep secrets on the host’s machine while still letting the team run the app.
- Preserve credit for every contributor in Git history.
- Keep working through poor connectivity and, optionally, when the host is offline.
- Keep code private from the server operator through end-to-end encryption.

#### Non-goals

- Education or classroom features (dashboards, exam lockdown, push-to-class).
- Replacing Git, pull requests or code review tools.
- Built-in video or voice calling (CoEdit may link out to existing call tools).
- Shared debugging sessions in the MVP or v1.0.
- Non-text editors (notebooks, images, custom visual editors) in v1.0.
- Collaborators pushing to the repository. Only the host commits and pushes.

### 3. Personas

| **Persona** | **Description** | **Needs** |
|---|---|---|
| Host | Developer who owns the working copy and starts the session. Has the repository, credentials and secrets. | Share precisely, control access, keep secrets safe, commit with proper credit. |
| Collaborator (Editor) | Teammate, client developer or contributor invited to edit. | Join in one click, edit naturally, run the app when allowed, see what others are doing. |
| Viewer | Stakeholder, reviewer or new team member who watches without editing. | Follow along, see changes live, leave comments. |
| Team admin (v1.x) | Person responsible for tooling and security in an organisation. | Self-host the server, enforce policies, audit sessions. |

### 4. Key concepts

| **Term** | **Meaning** |
|---|---|
| Room | A collaboration session with its own ID, participants, share scope and encryption key. |
| Share scope | What the host shares: one file, a set of files, a folder or the whole workspace. |
| Invite link | A URL that lets someone request to join a room. It carries the room’s encryption key in a part of the link that is never sent to the server. |
| Host-based mode | Default. The room exists only while the host is connected. |
| Keep-alive mode | Optional. An encrypted copy of the room is stored on the server so collaborators can continue while the host is offline. |
| Protected file | A file whose contents never leave the host’s machine (for example `.env`, private keys). Collaborators can still run code that uses it. |
| Run permission | Permission to execute commands on the host’s machine. Separate from edit permission. |
| Attribution ledger | CoEdit’s record of which participant changed which file, used for Git credit and contribution stats. |

### 5. User journeys

#### J1 — Share and invite

- The host right-clicks a file or folder (or uses the CoEdit panel) and chooses **Share with CoEdit**, or runs “CoEdit: Share Workspace”.
- CoEdit shows the share scope, the number of files, and which files will be protected. The host adjusts if needed.
- The host chooses defaults for new joiners (Viewer or Editor; run permission off by default), link expiry and whether approval is required (on by default).
- CoEdit creates the room and copies the invite link. The host sends it by any channel (Slack, email, WhatsApp).

#### J2 — Join

- The collaborator clicks the link. Their browser opens VS Code (installing the extension first if needed).
- CoEdit asks them to sign in with GitHub, or to enter a display name if anonymous guests are allowed.
- The host sees “Ama Mensah wants to join” with name and avatar, and chooses Accept as Viewer, Accept as Editor, or Decline.
- On acceptance, the shared files appear in the collaborator’s explorer and the host’s current file opens.

#### J3 — Co-edit

- Everyone types freely. Changes appear for all participants within a fraction of a second.
- Each participant has a colour. Their cursor, selection and a name label appear in the editor, their avatar appears in the participants panel, and badges in the file explorer show who is in which file.
- Anyone can click a participant to jump to where they are, or follow them continuously.

#### J4 — The host goes offline

- **Keep-alive off (default):** collaborators see “Host disconnected — waiting to reconnect”. Editing pauses (read-only). If the host returns within the grace period, the session resumes; otherwise it ends.
- **Keep-alive on:** collaborators keep editing. When the host returns, CoEdit shows a summary (“37 changes in 5 files by Kofi and Ama”) and applies them to disk after the host approves, merging with any changes the host made locally in the meantime.

#### J5 — Commit with credit

- The host stages changes in the normal Source Control view.
- CoEdit adds `Co-authored-by:` lines to the commit message for each collaborator who changed the staged files. The host can remove any of them.
- The host commits and pushes with their own credentials. Collaborators never need repository access.

#### J6 — Run the app with hidden secrets

- A collaborator with run permission chooses “Run: npm start” from the CoEdit panel.
- The first time in a session, the host confirms (“Kofi wants to run npm start — Allow / Always allow this session / Deny”).
- The command runs on the host’s machine, where the `.env` file and keys exist. Output streams to everyone, with secret values masked.
- If the app serves a web page, the host can share the port so collaborators can open it on their own machines (v1.0).

#### J7 — Review history

- Anyone opens “CoEdit: Session History”.
- A timeline replays the session. Text is coloured by author, and a summary shows each person’s contribution (lines added and removed, files touched, active time).

### 6. Functional requirements

Priority: **P0** = required for MVP; **P1** = required for v1.0 (most in Beta); **P2** = later.

#### 6.1 Share scope

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| SH-1 | Share a single file from the editor or explorer context menu. | P0 |
| SH-2 | Share a folder, including its subfolders. | P0 |
| SH-3 | Share the whole workspace (including multi-root workspaces). | P0 |
| SH-4 | Share a hand-picked set of files and folders. | P1 |
| SH-5 | Before sharing, show the scope, file count and the list of protected files that will be withheld. | P0 |
| SH-6 | The host can add or remove files and folders from the scope during a session. | P1 |
| SH-7 | Files created by any participant inside the shared scope are shared automatically; files outside it are never shared. | P0 |

#### 6.2 Invite links and access

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| IN-1 | Generate an invite link per room and copy it to the clipboard. | P0 |
| IN-2 | Links open VS Code and the extension directly; if the extension is missing, the user is guided to install it. | P0 |
| IN-3 | The room encryption key travels in the link fragment and is never sent to any server. | P0 |
| IN-4 | Host approval of each joiner is on by default and can be turned off per room. | P0 |
| IN-5 | Links can expire (1 hour, 24 hours, 7 days, never) and be revoked by the host at any time. | P1 |
| IN-6 | Optional restriction of a room to named GitHub accounts or email domains. | P2 |

#### 6.3 Joining and identity

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| JN-1 | Sign in with GitHub through VS Code’s built-in authentication. | P0 |
| JN-2 | Anonymous guests with a display name, if the host allows them (always require approval). | P1 |
| JN-3 | Show name and avatar to the host in the join request. | P0 |
| JN-4 | A guest can leave at any time; the host can remove any participant. | P0 |

#### 6.4 Real-time sync

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| SY-1 | Edits by any participant appear for all others automatically, with no save or refresh. | P0 |
| SY-2 | Simultaneous edits to the same file, including the same line, merge without conflicts or lost text. | P0 |
| SY-3 | All participants converge to identical file contents. | P0 |
| SY-4 | File create, rename and delete inside the scope sync to all participants. | P0 |
| SY-5 | Correct handling of Unicode (including emoji) and both LF and CRLF line endings. | P0 |
| SY-6 | Large files: files over a configurable size (default 2 MB) and binary files are shared read-only. | P1 |

#### 6.5 Presence and awareness

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| PR-1 | Each participant has a stable, distinct colour. | P0 |
| PR-2 | Show remote cursors and selections in the participant’s colour, with a name label. | P0 |
| PR-3 | Participants panel with avatar, name, role, current file and connection status. | P0 |
| PR-4 | File explorer badges showing who has each file open. | P1 |
| PR-5 | Status bar item showing session state and participant count. | P0 |
| PR-6 | Optional “recent changes” highlight: text changed in the last few seconds is tinted with the author’s colour. | P1 |

#### 6.6 Roles and permissions

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| PM-1 | Roles: Host, Editor, Viewer. The host can change any participant’s role during the session. | P0 |
| PM-2 | Run permission is granted separately from the Editor role, and is off by default. | P1 |
| PM-3 | Viewers cannot change any file; attempted edits are blocked with a clear message. | P0 |
| PM-4 | Only the host can change the share scope, protection rules or keep-alive setting. | P0 |

#### 6.7 Session persistence (hybrid)

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| PS-1 | Default host-based mode: the room is available only while the host is connected. | P0 |
| PS-2 | Grace period (default 5 minutes) during which the room survives a host disconnect; guests become read-only. | P0 |
| PS-3 | “Keep this room alive” setting: encrypted room state is stored on the server and guests can keep editing while the host is offline. | P1 |
| PS-4 | On host return, show a summary of changes made while away and apply them to disk only after host approval. | P1 |
| PS-5 | Merge correctly when the host also changed files locally while away (for example after a git pull). | P1 |
| PS-6 | Protected files are never stored on the server in any mode. | P0 |
| PS-7 | The host can end a room and delete its stored data. | P1 |

#### 6.8 Git integration and attribution

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| GT-1 | Only the host can commit, push, pull or run any Git operation. Guests have no Git access through CoEdit. | P0 |
| GT-2 | Record which participants changed each file since the last commit (attribution ledger). | P1 |
| GT-3 | Add `Co-authored-by: Name <email>` lines to the host’s commit message for contributors to the staged files; the host can edit them. | P1 |
| GT-4 | Guests can provide the email to use for credit; GitHub “noreply” addresses are supported. | P1 |
| GT-5 | Guests can see a read-only view of uncommitted changes in the shared scope. | P2 |
| GT-6 | External changes on the host (git checkout, pull, formatter) are synced to guests. | P1 |

#### 6.9 Protected files and secrets

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| SC-1 | Built-in protection list: `.env` and `.env.*`, private keys and certificates (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`), credential files (`.npmrc`, `.aws/`, `credentials.*`, `secrets.*`). | P0 |
| SC-2 | Files matched by `.gitignore` are protected by default (host can change this). | P0 |
| SC-3 | A `.coeditignore` file (same syntax as `.gitignore`) for project-specific rules. | P0 |
| SC-4 | Protected file contents never leave the host machine — not to guests, not to the server, not in search results, previews or logs. | P0 |
| SC-5 | Guests see protected files as locked placeholders (name only) or not at all, per host setting. | P0 |
| SC-6 | Guests cannot change protection rules; edits to `.gitignore` or `.coeditignore` by guests do not change protection until the host approves. | P0 |
| SC-7 | Secret values from protected files are masked in all shared output. | P1 |
| SC-8 | When granting run permission, the host sees a plain warning that people who can edit and run code could print secrets. | P1 |

#### 6.10 Run commands, terminal and ports

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| RN-1 | The host defines runnable commands (detected from `package.json` scripts, tasks and launch configurations, or added manually). | P1 |
| RN-2 | Guests with run permission can start and stop those commands; they execute on the host machine with the host’s environment. | P1 |
| RN-3 | Host confirmation the first time each guest runs a command in a session. | P1 |
| RN-4 | Output streams live to all participants, with masking applied (SC-7). | P1 |
| RN-5 | Port sharing: a web server running on the host can be opened by guests on their own machines. | P1 |
| RN-6 | Fully interactive shared terminal (guest typing into a host shell), with a separate permission. | P2 |

#### 6.11 Follow mode and navigation

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| FL-1 | Jump to a participant’s current position with one click. | P0 |
| FL-2 | Follow a participant continuously; following stops when you navigate yourself. | P1 |
| FL-3 | The host can “bring everyone here” to make all participants follow them. | P1 |

#### 6.12 Comments

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| CM-1 | Add comments anchored to a line or selection; anchors stay attached as code moves. | P1 |
| CM-2 | Reply to and resolve comment threads. Viewers can comment. | P1 |
| CM-3 | Export unresolved comments to a Markdown file or as GitHub pull request review comments. | P2 |

#### 6.13 History replay and contribution insight

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| HI-1 | Record a timestamped, author-tagged history of all changes in the session. | P1 |
| HI-2 | History view with a timeline slider that replays any shared file, text coloured by author. | P1 |
| HI-3 | Contribution summary per participant: characters and lines added and removed, files touched, active time. | P1 |
| HI-4 | History is stored on the host machine (and, for keep-alive rooms, encrypted on the server); the host can delete it. | P1 |

#### 6.14 Section locks

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| LK-1 | A participant can lock a range of lines (“I’m working on this function”) for a set time; others see the lock and cannot edit inside it. | P2 |
| LK-2 | The host can release any lock. | P2 |

#### 6.15 Unreliable networks

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| NW-1 | Automatic reconnection with backoff; no lost edits after a short disconnect. | P0 |
| NW-2 | Guests can keep typing while briefly offline; changes merge when they reconnect. | P1 |
| NW-3 | Low-data mode: fewer presence updates, compressed and batched changes. | P1 |
| NW-4 | Connection quality indicator per participant. | P1 |

#### 6.16 Later features

| **ID** | **Requirement** | **Priority** |
|---|---|---|
| LT-1 | Join from a web browser without VS Code (web editor connected to the same room). | P2 |
| LT-2 | AI participant: an AI assistant joins with its own avatar and cursor; its edits are labelled as AI-written in history and attribution. | P2 |
| LT-3 | Team administration: self-hosted server policies, single sign-on, audit log of sessions and joins. | P2 |
| LT-4 | Support for other VS Code-based editors that use Open VSX (VSCodium, Cursor and others). | P1 |

### 7. Permissions matrix

| **Action** | **Host** | **Editor** | **Editor + Run** | **Viewer** |
|---|---|---|---|---|
| View shared files | Yes | Yes | Yes | Yes |
| Edit shared files | Yes | Yes | Yes | No |
| Create, rename, delete files in scope | Yes | Yes | Yes | No |
| See protected file contents | Yes | No | No | No |
| Run host-defined commands | Yes | No | Yes | No |
| Open shared ports | Yes | Yes | Yes | Yes (if host allows) |
| Comment | Yes | Yes | Yes | Yes |
| Git operations | Yes | No | No | No |
| Change scope, roles, protection, keep-alive | Yes | No | No | No |
| Approve joiners, remove participants | Yes | No | No | No |

### 8. Non-functional requirements

| **Area** | **Requirement** |
|---|---|
| Latency | Edit visible to other participants in under 150 ms (median) when participants and server are in the same region; under 500 ms (95th percentile) across regions. |
| Scale | Up to 25 concurrent participants per room and 20,000 files in scope (v1.0). Typing must stay smooth with 10 active editors in one file. |
| Correctness | No lost edits and guaranteed convergence under concurrent editing, reconnection and keep-alive merges. Verified by automated randomised tests. |
| Security | End-to-end encryption of all content; the server cannot read code. Protected files never leave the host. All network input is validated. |
| Privacy | No telemetry without opt-in. The server stores only what is needed for routing and, for keep-alive rooms, encrypted state. |
| Reliability | Recover automatically from network drops up to the grace period with no user action. |
| Bandwidth | Typing in low-data mode uses under 5 KB/s per active editor on average. |
| Performance | Extension activation under 500 ms; no noticeable typing lag with sync running. |
| Compatibility | Windows, macOS and Linux; VS Code stable; published to the VS Code Marketplace and Open VSX. |
| Accessibility | Participant colours chosen for contrast in light and dark themes; information never conveyed by colour alone (names and initials always shown). |

### 9. User experience notes

- **CoEdit sidebar** with three sections: Participants (avatars, roles, status), Shared Files (scope and protected files) and Session (link, keep-alive, run commands, history).
- **Status bar:** “CoEdit: 3 people” with connection state; click to open the sidebar.
- **Notifications** only for things that need a decision (join requests, run requests, changes waiting for approval). Everything else is shown quietly.
- **Name labels** on remote cursors appear when the person is typing or moving and fade after a few seconds, to avoid clutter.
- **Plain language** everywhere: “Kofi is editing auth.ts”, not technical session states.

### 10. Release plan

| **Release** | **Contents (requirement IDs)** | **Exit criteria** |
|---|---|---|
| MVP v0.1 | SH-1–3, SH-5, SH-7; IN-1–4; JN-1, JN-3, JN-4; SY-1–5; PR-1–3, PR-5; PM-1, PM-3, PM-4; PS-1, PS-2, PS-6; GT-1; SC-1–6; FL-1; NW-1 | Five internal teams use it for two weeks with no lost edits and no protected-file leaks. |
| Beta v0.5 | PS-3–5; GT-2–4, GT-6; RN-1–4; PM-2; SC-7, SC-8; FL-2, FL-3; per-user undo; SH-4, SH-6; IN-5 | External beta with 20+ teams; crash-free sessions above 99%. |
| v1.0 | CM-1, CM-2; HI-1–4; NW-2–4; RN-5; PR-4, PR-6; SY-6; JN-2; LT-4; PS-7 | Public launch on both marketplaces; non-functional targets met. |
| v1.x | IN-6; GT-5; RN-6; CM-3; LK-1, LK-2; LT-1–3 | Driven by user demand. |

### 11. Success metrics

- **Activation:** share-to-join conversion (links created that result in at least one accepted joiner) above 60%.
- **Engagement:** median session length and weekly active rooms per team.
- **Retention:** teams that run sessions in at least three separate weeks of their first five.
- **Quality:** zero confirmed lost-edit or protected-file-leak incidents; crash-free sessions above 99.5% at v1.0.
- **Satisfaction:** rating of 4.5 or higher on the marketplaces.

### 12. Risks and mitigations

| **Risk** | **Impact** | **Mitigation** |
|---|---|---|
| VS Code undo stack cannot be controlled by extensions | Users undo each other’s work | Per-user undo implemented by CoEdit and bound to Ctrl+Z in shared files (Beta). |
| Secrets leak through code that prints them | Credential exposure | Separate run permission, host confirmation, output masking, warnings, guidance to use development secrets. |
| Sync bugs cause divergence or lost text | Loss of trust | Use Yjs rather than custom sync; randomised convergence tests; automatic resync on detected drift. |
| Merging keep-alive changes with local disk changes | Overwritten work | Three-way merge against the last synced snapshot; host approval before writing to disk. |
| Network conditions (NAT, firewalls, unstable links) | Failed or dropped sessions | Relay server over WebSocket on port 443; reconnection; offline tolerance. |
| Competing with a free incumbent | Low adoption | Lead with differentiators Live Share lacks: keep-alive, hidden-but-usable secrets, Git credit, history, self-hosting. |
| Server operating cost | Unsustainable hosting | Stateless relay; store only keep-alive rooms; self-hosting option. |

### 13. Open questions

- Licence and business model: fully open source, open core (paid team features) or commercial?
- Build on Eclipse OCT or directly on Yjs? (Decide after the two-week spike.)
- Who operates the default relay server, and in which regions?
- Should anonymous guests be allowed at all in production use?
- How long should keep-alive rooms be retained when no one connects (proposal: 30 days)?
- Should history replay be on by default, given that it records everyone’s keystrokes? (Proposal: on, with a visible indicator and host control.)

### 14. Assumptions

- Participants use VS Code or a compatible editor with internet access to the relay server.
- Hosts are trusted with their own secrets and are responsible for granting run permission sensibly.
- Most sessions have 2–6 participants; larger rooms are supported but less common.
