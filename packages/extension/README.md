# CoEdit

Edit code together in VS Code, live, like a shared document. Share a file, a folder or a whole project with a link, approve who joins, and see everyone's cursors as you work. Run, debug, review and even use an AI together. People without VS Code can join from a browser.

No account is needed, and everything is end-to-end encrypted.

**On this page:** [Quick start](#quick-start) · [Who can do what](#who-can-do-what) · [Sharing](#share-and-invite) · [Editing](#edit-together) · [Comments and review](#comment-suggest-and-review) · [Running and debugging](#run-test-and-debug-together) · [AI](#work-with-an-ai) · [Teaching and interviews](#teach-and-interview) · [History and Git](#history-summaries-and-git) · [Browser guests](#join-from-a-browser) · [Settings](#settings) · [Problems](#if-something-goes-wrong)

Commands below are in the Command Palette: press `Ctrl+Shift+P` (`Cmd+Shift+P` on a Mac) and type "CoEdit". You only see commands that work right now, so most appear once you are in a session, and some are only for the host.

## Quick start

**Host a session**

1. Right-click a file or folder in the Explorer and choose **Share with CoEdit**.
2. CoEdit shows what will be shared and what stays private. Confirm, and the invite link is copied for you.
3. Send the link in any chat app.
4. When someone opens it, choose **Allow Editing**, **Allow Suggesting**, **Allow Viewing** or **Decline**.

**Join a session**

1. Open the invite link and choose **Open in VS Code**, or **Join in this browser instead** if you do not have VS Code. You can also run **CoEdit: Join Session from Invite Link** and paste it.
2. Wait for the host to let you in.
3. The shared files appear in your Explorer. Open one and start typing.

Open the **CoEdit** icon in the Activity Bar to see the participants, shared files, session, debugging and AI views. New here? Run **CoEdit: Get Started** for a short walkthrough.

## Who can do what

The **host** is the person sharing. Their computer keeps the files, runs commands and runs Git. The host chooses a role for each guest and can change it at any time by right-clicking them in the **Participants** view.

|                                                   | Viewer                    | Suggesting                | Editor         | Host           |
| ------------------------------------------------- | ------------------------- | ------------------------- | -------------- | -------------- |
| See files, cursors, comments and shared output    | Yes                       | Yes                       | Yes            | Yes            |
| Write comments                                    | Yes                       | Yes                       | Yes            | Yes            |
| Propose changes                                   | No                        | Yes                       | Edits directly | Edits directly |
| Edit, create, rename and delete files, lock lines | No                        | No                        | Yes            | Yes            |
| Accept suggestions and the AI's file changes      | No                        | No                        | Yes            | Yes            |
| Run commands and notebook cells                   | If allowed, commands only | If allowed, commands only | If allowed     | Yes            |
| Type in the shared terminal                       | No                        | No                        | If allowed     | Yes            |
| Control debugging                                 | If allowed                | If allowed                | If allowed     | Yes            |

"If allowed" means the host has turned it on for that person with **Allow Running Commands**, **Allow Typing in the Shared Terminal** or **Allow Debugging**. Right-click them in the **Participants** view, or run the command and pick them. These let someone act on the host's computer, so allow only people you trust.

## Share and invite

- **Share just some files:** run **Share Files and Folders**. While hosting, right-click something in the Explorer and choose **Add to Shared Session** or **Stop Sharing with Session**.
- **Send the link again:** run **Copy Invite Link**, or **Show Invite QR Code** for someone next to you.
- **Control links:** links work for 7 days unless you change `coedit.inviteExpiry`. **New Invite Link** makes another one and **Revoke Invite Link** stops links working. People already in the session stay.
- **Limit who can ask to join:** **Restrict Who Can Join** takes GitHub accounts and email domains.
- **Remove someone:** right-click them and choose **Remove from Session**.
- **Keep the room open while you are away:** run **Keep This Room Alive (On/Off)**. Guests keep editing, and when you run **Resume a Kept Room** you review their changes before anything reaches your disk.
- **Finish:** the host runs **End Session**, guests run **Leave Session**.

### What stays private

Secret files never leave the host's computer. Guests see only their names. This covers `.env` files, private keys, `credentials.*`, `secrets.*`, `.npmrc`, `.aws/`, `.ssh/` and similar, plus anything you list in a `.coeditignore` file (same format as `.gitignore`) or in `coedit.protectedPatterns`. Files ignored by Git are not shared at all.

## Edit together

- **Find a shared file:** guests can run **Open Shared File** to search by name.
- **Cursors and names:** everyone has a colour. The Explorer marks files other people have open.
- **Undo** (`Ctrl+Z` or `Cmd+Z`) takes back only your own changes, never someone else's.
- **Follow someone:** click the eye next to their name. Your editor goes where they go until you type, click or scroll. **Jump to Participant** goes there once.
- **Bring everyone to you:** the host clicks **Bring Everyone Here** in the Participants view.
- **Lock lines you are working on:** select them, right-click and choose **Lock Selected Lines**, then pick 15 minutes to 2 hours. Others see a coloured band with your name and cannot edit there. **Release Line Lock** ends it early.
- **Notebooks:** open a shared `.ipynb` and edit cells together. To run cells as a guest, choose the kernel **Host's kernel (CoEdit)**. They run on the host's computer, and everyone sees the output.
- **Your name:** run **Edit Profile** to set your name and the email used for Git credit. **Link GitHub Account** adds a verified badge, and is optional.

Files over 2 MB and binary files are read-only. Change the size with `coedit.maxEditableFileSizeKB`.

## Comment, suggest and review

- **Comment:** click the **+** in the gutter of a shared file. Threads stay attached to their code as it changes. Reply, resolve or reopen them in place.
- **Suggest changes:** people let in with **Allow Suggesting** type as usual, but their changes arrive as suggestions. Right-click someone and choose **Switch to Suggesting**, or run **Suggestion Mode for Everyone (On/Off)**.
- **Decide on suggestions:** hover over one to accept or reject it, or run **Review Suggestions**, **Accept All Suggestions** or **Reject All Suggestions**. The author gets the credit.
- **See what the host changed:** guests run **Review Host's Changes**. Once the host agrees, you see their uncommitted changes next to the live files.
- **Take comments out of the session:** **Export Comments to Markdown** writes the open threads to a document. The host can run **Post Comments as a Pull Request Review** to put them on the branch's GitHub pull request.

## Run, test and debug together

Everything here runs on the host's computer. Values from secret files are replaced with `••••`. Masking catches accidents, not someone determined to print a secret.

- **Commands:** run **Run Shared Command** to pick an npm script, task, Node launch configuration or your own entry from `coedit.runCommands`. Everyone sees the output. The host confirms each command the first time a guest runs it, or chooses **Always Allow This Session** to stop being asked about that person. **Stop Shared Command** stops it.
- **Shared terminal:** the host runs **Open Shared Terminal**, and everyone can watch. The host can allow an editor to type, use **Take Control of the Shared Terminal** to take over, and close it at any time. It works line by line, so full-screen programs such as Vim do not work.
- **Web apps:** the host runs **Share Port** and enters a port, such as 3000. Guests run **Open Shared Port** and get it at the same `localhost` address on their own computer. **Stop Sharing Port** ends it.
- **Test results:** have your tests write a JUnit XML report, for example `pytest --junitxml=junit.xml`, or Vitest or Jest with a JUnit reporter. Everyone sees the pass and fail count in the status bar, and failures are marked at the failing line. **Show Shared Test Failures** jumps to one.
- **Debugging:** the host starts debugging as usual. Everyone sees where it stopped, the call stack, variables and console in the **Debugging** view. People with **Allow Debugging** can set breakpoints, step, pause and continue.

## Work with an AI

1. As the host, run **Invite an AI** and choose a model. Models from other VS Code extensions, such as GitHub Copilot, are listed for you.
2. To use your own key instead, first run **Connect an AI with Your Own Key** and choose Claude, ChatGPT, Gemini or a local server such as Ollama or LM Studio.
3. Ask in the **AI** view, run **Ask the AI**, or start a comment with `@AI`. It sees the file you are in and any shared file you name.

Everyone sees the questions and answers. The AI's changes arrive as suggestions with its name on them. New, renamed and deleted files always wait until someone accepts them in the **AI** view or with **Review File Changes from the AI**.

The host can choose who may ask (**Choose Who Can Ask the AI**), let it change files without asking (**Let the AI Edit Directly (On/Off)**), limit requests per hour with `coedit.ai.requestsPerHour`, and send it away (**Remove the AI**).

The AI is sent the request, recent chat, the list of shared file names and the files you ask about, with secrets masked. It is never sent secret files or files you do not share. Your key stays in VS Code's secret storage and goes only to its provider. **Disconnect an AI and Forget Its Key** removes it.

## Teach and interview

**Classroom**

1. While hosting, run **Turn On Classroom Mode**. New people are offered as viewers first, and students can use **Raise or Lower My Hand**.
2. Run **Start an Exercise**, choose up to 20 files and name it. Each student gets a private copy that only they and you can see.
3. Open a student's work with **Open an Exercise Copy**, and leave feedback with **Add a Note to This Exercise Copy**.
4. Run **Collect Exercise Copies** to save everyone's work, one folder per student, then **End the Exercise**.

**Interviews**

1. Run **Start an Interview Timer**. Everyone sees the timer.
2. Run **Open Private Interview Notes** to write notes that stay on your computer.
3. Run **End the Interview and Write a Summary** to get a document with who took part, the length, the changed files and your notes.

## History, summaries and Git

- **Replay a session:** run **Session History** to see how each file changed, coloured by who wrote what, and what each person added. Everyone sees when a session is being recorded. Guests can ask to see it, and the host decides. Turn it off with **Record Session History (On/Off)**, or remove it with **Delete Session History**.
- **Summarise a session:** choose **Create Summary** when a session ends, or run **Create Session Summary** while hosting. You get a Markdown document of changed files, who changed them, open comments, accepted suggestions and AI requests. Use it as a pull request description.
- **Credit everyone:** run **Commit with Co-authors** to add a `Co-authored-by` line for each person who changed the staged files, or turn on `coedit.autoCoAuthors` to do it every time.

## Join from a browser

Open the invite link and choose **Join in this browser instead**. With the same permissions as in VS Code, you can edit, suggest, comment, follow people, manage files, edit notebooks and chat with the AI. The tabs under the editor are **Run**, **Terminal**, **Debug**, **Tests**, **Ports**, **Changes**, **Locks** and **History**.

What is different in the browser: you cannot open files while the host is away, images in notebook outputs do not show, and shared web apps that need live reload, WebSockets or cookie sign-in may not work.

## Settings

Open Settings and search for "CoEdit". Every setting:

| Setting                         | What it does                                             | Default          |
| ------------------------------- | -------------------------------------------------------- | ---------------- |
| `coedit.displayName`            | The name others see                                      | Your Git name    |
| `coedit.creditEmail`            | Email used for Git credit                                | Empty            |
| `coedit.protectedPatterns`      | More files that must never leave your computer           | None             |
| `coedit.protectGitignored`      | Hide files ignored by Git from guests                    | On               |
| `coedit.redactPatterns`         | More text to mask in output, as regular expressions      | None             |
| `coedit.runCommands`            | More commands guests can run                             | None             |
| `coedit.inviteExpiry`           | How long invite links work: `1h`, `24h`, `7d` or `never` | `7d`             |
| `coedit.keepAliveDefault`       | Keep new rooms open while you are away                   | Off              |
| `coedit.autoSaveSharedFiles`    | Save files after guests edit them                        | On               |
| `coedit.perUserUndo`            | Undo only your own changes                               | On               |
| `coedit.recordHistory`          | Record sessions you host                                 | On               |
| `coedit.shareTestResults`       | Share test results from JUnit reports                    | On               |
| `coedit.testReports`            | Where to look for those reports                          | Common names     |
| `coedit.autoCoAuthors`          | Add co-author lines to commits                           | Off              |
| `coedit.ai.requestsPerHour`     | AI requests each guest can make in an hour               | 20               |
| `coedit.ai.coAuthor`            | Credit the AI in co-author lines                         | On               |
| `coedit.highlightRecentChanges` | Briefly tint what others just typed                      | On               |
| `coedit.addWorkspaceFolder`     | Show shared files in your Explorer when you join         | On               |
| `coedit.offerProblemReports`    | Offer to open a GitHub issue when a command fails        | Off              |
| `coedit.lowDataMode`            | Use less data on slow connections                        | Off              |
| `coedit.maxEditableFileSizeKB`  | Largest file that can be edited together                 | 2048             |
| `coedit.serverUrl`              | The relay to use                                         | The public relay |

## If something goes wrong

- **Connecting is slow at first.** The free public relay sleeps when nobody uses it and can take up to a minute to wake.
- **The invite link does not work.** It may have expired or been revoked, or the host ended the session. Ask for a new link.
- **You cannot type in a file.** You may be a viewer, the lines may be locked, or the file may be binary or too large.
- **A guest cannot run something.** Right-click them in the **Participants** view and allow it.
- **A file shows only its name.** It is protected, so its contents stay with the host.
- **Still stuck?** Run **Report a Problem**. It opens a GitHub issue with your versions and recent log, with links and keys removed, for you to check before you send it. Or write to us at [github.com/Joeboy77/coedit/issues](https://github.com/Joeboy77/coedit/issues).

## Privacy and security

Only the host's computer reads, writes and runs files. The relay passes on encrypted messages and cannot read your code, and the key travels only in the part of the invite link that browsers never send. There is no telemetry. Find out how to report a security problem in our [security policy](https://github.com/Joeboy77/coedit/blob/main/SECURITY.md).

CoEdit uses the public relay at `https://coedit-relay.onrender.com` unless you change it. To run your own, with your own sign-in rules, see the [project page](https://github.com/Joeboy77/coedit#running-a-relay) and set `coedit.serverUrl`. CoEdit is free and open source under the MIT licence.
