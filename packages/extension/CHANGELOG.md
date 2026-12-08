# Changelog

## 1.0.4

- The size above which files are shared read-only is now a setting, `coedit.maxEditableFileSizeKB` (2 MB by default).

## 1.0.3

- Guests are told right away when they are declined, removed or the session ends, even through hosting proxies that drop WebSocket close messages.
- Two windows signed in as the same person no longer keep disconnecting each other.

## 1.0.2

- A guest whose window reloads right after joining rejoins straight away instead of timing out.
- Reconnecting from a new window takes over from the old connection instead of being refused.

## 1.0.1

- Guests waiting for the host to let them in are no longer disconnected after ten seconds.
- The Shared Files view lists what is shared, with protected files marked, and opens files when clicked.
- The Session view shows the session status, the invite link, keep-alive, recording, shared ports, history and end or leave.
- Hosts can copy the invite link from the top of the Participants view or its title bar.
- Join failures say what went wrong.

## 1.0.0

First public release: live co-editing with presence and per-user undo, protected files, keep-alive rooms with reviewed merges, shared run commands with masked secrets, Git co-author credit, follow mode, comment threads, invite expiry and revocation, scope changes during a session, session history with replay and contribution stats, port sharing, low-data mode and connection quality.
