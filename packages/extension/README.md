# CoEdit

Real-time collaborative editing for VS Code. Share a file, a folder or a whole project with a link, approve who joins, and edit the same code together with everyone's cursors visible. No account needed, and everything is end-to-end encrypted.

## Getting started

1. Right-click a file or folder in the Explorer and choose **Share with CoEdit**. CoEdit shows what will be shared and what stays private, then copies an invite link.
2. Send the link. When someone opens it, VS Code asks you to let them in as an editor or a viewer.
3. They see your files in their Explorer and edit with you live.

To join, open an invite link or run **CoEdit: Join Session from Invite Link** and paste it. You can cancel while you wait for the host.

New to CoEdit? Run **CoEdit: Get Started** for a short walkthrough.

## What you can do

- **Edit together** with live cursors, selections and names. Undo only undoes your own changes.
- **Keep secrets safe.** `.env` files, keys and credentials, anything in `.coeditignore` and the `coedit.protectedPatterns` setting are shown by name only and never leave your machine. Files ignored by Git are not shared at all.
- **Run the app for everyone.** Guests you allow can run the project's npm scripts and tasks on your machine and watch the output, with secret values masked.
- **Share a web app.** **CoEdit: Share Port…** lets guests open a server you are running at the same `localhost` address on their own computer.
- **Follow someone** across files with the eye button in the Participants view, or **Bring Everyone Here** as the host.
- **Share a terminal.** As the host, run **CoEdit: Open Shared Terminal** to open your shell for everyone to watch, and allow guests one by one to type into it. Secret values are masked in its output. You can take control back or close it at any time. It runs commands line by line; full-screen programs such as editors are not supported.
- **Lock lines you are working on.** Select them and run **CoEdit: Lock Selected Lines…** to keep everyone else out for 15 minutes to 2 hours. Others see a coloured band with your name, and their typing there is refused. A lock ends when its time is up, when you leave, or when you or the host release it.
- **Invite an AI.** Bring Claude, GPT, Gemini or any model you have in VS Code into the session. People you allow ask it from the **AI** view or with an `@AI` comment, and its changes arrive as suggestions labelled with its name. Use a model from another extension, or connect Claude, ChatGPT, Gemini or a local model server with your own key. It remembers the conversation, can propose new, renamed or deleted files for you to accept, and browser guests can chat with it too. It never sees protected files, and secrets are masked.
- **Debug together.** Start debugging as usual and everyone sees where it stopped, the call stack, variables and console in the **Debugging** view. Choose **Allow Debugging** on a participant to let them set breakpoints and step. Secrets are masked and the program only runs on your computer.
- **Suggest instead of editing.** Let guests in with **Allow Suggesting**, switch someone with **Switch to Suggesting**, or run **CoEdit: Suggestion Mode for Everyone (On/Off)**. Their typing reaches you as suggestions you accept or reject from the hover or **CoEdit: Review Suggestions…**, and accepted suggestions credit their author.
- **Comment** on any line of a shared file. Threads stay attached to their code as it changes.
- **Review the host's work.** Guests run **CoEdit: Review Host's Changes** to see the host's uncommitted changes to the shared files side by side with the live files, once the host agrees. Protected files are never included, and secret values are masked.
- **Turn comments into a review** with **CoEdit: Export Comments to Markdown**, or, as the host, **CoEdit: Post Comments as a Pull Request Review…** to post open threads on your branch's GitHub pull request from your own GitHub account.
- **Keep a room alive** while you are away. Guests keep editing, and you review their changes before anything reaches your disk.
- **Credit everyone in Git.** Turn on `coedit.autoCoAuthors` to add `Co-authored-by` lines for the people who edited the files you commit.
- **Replay the session** with **CoEdit: Session History**: a timeline of each file, coloured by who wrote what, and a summary of each person's contribution. Everyone sees when a session is recorded.
- **Summarise the session.** **CoEdit: Create Session Summary** writes a Markdown document of who changed what, open comments, accepted suggestions and AI requests, ready for a pull request description.
- **Join from a browser.** People without VS Code can edit, run, debug, review and chat with the AI from the invite link, with the same permissions.
- **Invite in person** with **CoEdit: Show Invite QR Code**, or copy, renew and revoke links from the Session view.
- **Work on slow connections** with `coedit.lowDataMode`.
- **Large and binary files** are shared read-only. Files over 2 MB count as large; change that with `coedit.maxEditableFileSizeKB`.

## Privacy and security

Only the host's machine reads, writes and runs anything. The relay forwards encrypted messages and never sees your code; the room key travels only in the invite link's fragment. There is no telemetry. Identity is a device key and a display name, and you can link GitHub to show a verified badge.

## Your own relay

CoEdit uses the public relay at `https://coedit-relay.onrender.com` by default. To run your own, see the [project repository](https://github.com/Joeboy77/coedit) and set `coedit.serverUrl`.

## Feedback

Report problems and ideas at [github.com/Joeboy77/coedit/issues](https://github.com/Joeboy77/coedit/issues), or run **CoEdit: Report a Problem…** to open an issue prefilled with your versions and recent CoEdit log, with invite links and keys removed. Turn on `coedit.offerProblemReports` to be offered this whenever a CoEdit command fails. CoEdit never sends the report itself: you check it in your browser and choose whether to submit.
