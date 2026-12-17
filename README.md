<p align="center">
  <img src="assets/m4code.png" alt="m4code icon" width="72" />
</p>

<h1 align="center">m4code</h1>

<p align="center">
  A desktop workspace for running Claude Code, Codex, OpenCode, and Google Antigravity side by side.
</p>

<p align="center">
  <a href="https://github.com/m4rocks/m4code/releases">Releases</a> ·
  <a href="#supported-agents">Supported agents</a> ·
  <a href="#features">Features</a> ·
  <a href="#development">Development</a>
</p>

---

m4code runs coding-agent sessions around the CLIs you already use, over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP). A Rust host owns the sessions; the window is a [Tauri](https://tauri.app) app with a React interface that talks to the host over one WebSocket. Because the host owns the sessions, closing the window does not stop them, and a browser on another device you pair can watch and drive the same sessions.

Version 1.0 is a rewrite of the earlier GPUI app and is in alpha. It installs next to the old app under a new identity, and it can import the old app's projects and sessions.

> **m4code is an independent project. It is not affiliated with, endorsed by, or sponsored by Anthropic.** Claude and Claude Code are trademarks of Anthropic.

## Install

Installers for Windows, macOS on Apple Silicon, and Linux are attached to each release (there is no Intel Mac build). They are not signed, so your system warns on first launch. Once installed, m4code checks for new releases in the background and asks before restarting to install one.

Sign in through the CLI of each agent you plan to use. m4code uses your existing local credentials and never asks for API keys or account logins of its own.

## Supported agents

| Agent | Requirements | Notes |
| --- | --- | --- |
| **Claude Code** | `claude` CLI, Node 22+ | Runs through the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`). Keeps your `claude` sign-in, plugins, and settings. |
| **Codex** | Node, `codex login` | Runs through its ACP adapter from npm, downloaded on first run. |
| **OpenCode** | `opencode` on `PATH` | Uses the providers configured in OpenCode. |
| **Google Antigravity** | `agy` CLI, signed in | Runs the unmodified CLI through ACP. |

Install coding agents globally, sign in or switch accounts, turn agents on or off, choose which of each one's models the pickers offer and whether harnesses may delegate to each other (every agent, Antigravity, Codex and OpenCode included, can start subagents on the others through m4code's `spawn_subagent` tool; the report comes back to its chat), and pick defaults for model, effort, and permission mode, in first-time setup or **Settings** under **Harnesses**. m4code asks each agent you turned on for its models when it starts and whenever that page opens, so the pickers list them before your first session.

> **Antigravity terms note.** Google's [Antigravity terms (§6)](https://antigravity.google/terms) and [FAQ](https://antigravity.google/docs/faq) permit third-party ACP interfaces and headless CLI tasks around the unmodified runtime. Antigravity credentials stay with its runtime. Using it as a raw model proxy or sharing individual entitlements remains prohibited.

## Features

- **Updates.** Open **Settings → Updates** to check m4code and the four coding agents on a selected device. The desktop checks at launch and every six hours unless you turn off automatic checks. It downloads signed app releases and waits for you to restart. Finish active sessions first. Review each agent's installer before updating. For custom paths or other package managers, use the original installer.
- **Usage by device.** With multiple desktops connected, choose a device above the usage bars in the sessions sidebar, including on mobile. On a phone or tablet, tap a row for usage, pace and reset details. On desktop, hover over a bar for the same details. Refresh reads that device's accounts without switching your session.
- **Agent credits.** Turn on **Settings / Source Control / Disable agent credits** to remove recognized agent co-authors and generated-by lines from commits and pull requests made through m4code. Human co-authors stay. New Claude Code sessions also disable automatic credits. For commands agents run themselves, m4code asks them to omit credits, including in merge messages.
- **GitHub pane.** Switch between Issues and Pull requests under the repository name. Search directly or open **Filters** to narrow the list. Active filters stay visible when collapsed. On an item, use **More actions** to copy links or titles, check out a branch, or close and reopen items when permitted.
- **GitHub attachments.** Open an issue or pull request in the GitHub pane to attach it to the current session in that repository. Starting a session from an item attaches it there too. Successful agent calls that identify an item through the GitHub CLI, a GitHub tool or a direct GitHub fetch also attach it. When a turn ends, GitHub links and explicit references such as `PR #123` and `issue #42` in agent replies attach too. Remove items from the right sidebar.

### Sessions

- **One list that keeps its order.** Sessions stay where they are, pinned first and then newest started, whatever they are doing. Archive a session and it folds away under **Archived** (if it was open, Home takes its place), pinned to the foot of the list beside snoozed sessions; an open shelf scrolls in its own short box, however many sessions it holds. Hover a session for its snooze and archive buttons at the end of its top line, middle-click it to archive it, or right-click it (or long-press on a touch screen) to archive, snooze, rename, pin, fork, compact, or delete it. A session that waits on you for an answer shows a pulsing blue question badge.
- **Sessions outlive the window.** By default, closing the window keeps m4code in the tray and the agents running. Turn off **Keep running in tray** under **Settings / General** to hide the tray icon and quit on close. Quitting asks first and names the sessions it would stop. Where the desktop shows no tray, closing asks whether to keep running.
- **Working means working.** A session reads as working from the moment it takes your message until its turn is really over: a queued message starts straight after the turn before it, a turn waiting on your answer still counts, an Antigravity turn stays open while a command it moved to the background runs, and a turn Claude Code or Antigravity starts on its own after one ends (to report a background task) shows as working until the agent closes it. While the agent's CLI is still loading, the conversation says so, with the agent's icon, and the start stays in the turn's trace as its first tool call. **Finished** is announced only then.
- **Archiving.** Archiving closes all terminal tabs belonging to that session. By default, when every attached GitHub issue and pull request has been seen open and is then closed or merged, and you are not viewing the session, the host asks the agent to clean up its temporary files and processes. After a successful turn, it checks GitHub again before archiving once you leave the session. A cancelled turn, an item never seen open, an open item or an incomplete check leaves the session open. Turn this off in **Settings / Sessions**.
- **Usage limits.** When an agent hits its limit, the session can pause, resume by itself when the exhausted usage window resets, or hand the conversation to another agent. Choose once for every session in **Settings** under **Sessions**.

### Chat

- **Composer.** Enter sends. While the agent works and the box is empty, the send button is a stop button; once you type, Enter queues the message (hold `Cmd`/`Ctrl` to see the button switch to the other action) and `Ctrl+Enter` (`Cmd+Enter` on macOS) steers the current turn. If the agent cannot take input mid-turn, the steer goes first when the turn ends. It appears in chat as **Steered** with a waiting label until the agent produces new output. Type `/` for the agent's commands (a new session offers the ones its harness last listed) and `@` to mention a file. Paste, drop, or pick images and files. Mentions, symbols, sessions and attachments sit in the text as badges, and look the same once the message is sent. Images are numbered (`Image 1`, `Image 2`) so you can refer to them, show a thumbnail in their badge, and open full size on a click.
- **Chips under the box.** The model chip holds the agent and model (star any model to pin it to a Favorites section at the top of the picker, synced across devices), a thicker thinking-level slider that offers the selected model's supported efforts and stays visible but disabled when none are supported or model effort data is unavailable (`←`/`→` step it), and the agent's own modes. The picker stays open after choosing a model so you can adjust its effort; picking another agent's model stages a handoff that runs when you send your next message. Beside it sit the permission mode (Full Access applies at once, Antigravity included: m4code approves its prompts for it), the project (shown for an open session and selectable for a new one), and the branch & worktree chip: switch the folder's branch, start a new session in an existing or new worktree, move an open session into another worktree (it restarts there and keeps its conversation; uncommitted files left behind are asked about first), or remove a worktree. Settings → Projects lists the worktrees m4code made. The agent can do the same with m4code's `list_worktrees` and `switch_worktree` tools, and carries on with its task in the new folder once it has moved; a session also follows Claude Code into a worktree it enters itself. Removing a worktree stops the idle agents of sessions in it, such as an archived one; only a session still working holds it. Turn on **Remove its worktree once merged** in Settings → Sessions and archiving a session deletes the worktree m4code made for it without asking, once nothing in it would be lost: no changed files, and its commits on the default branch or its attached pull request merged. Esc stops a working session from the message box too, and archiving or snoozing a session drops its row into its shelf.
- **Timeline.** Built on shadcn's AI Elements. Your message is a bubble on the right, under a note when you did not type it the usual way: steered in, sent by another session, a retry (with the model or thinking level it switched to), or m4code carrying on by itself after a usage limit; the agent's last message is markdown on the left with copy, quote and fork under it on hover; file and web links have inline icons, and GitHub issue and pull request links open in the GitHub pane, including links to other repositories. Everything the agent did on the way folds into one trace line between them: while it works, the step running now, the elapsed time and a Stop button; once done, `Worked for 1m 3s` with what it did (`edited 2 files, ran 12 commands`) and a red `1 failed` if a step failed. Open it to see every step: its words along the way, thoughts, reads grouped together, and each tool call with its file, how long it took, any failed exit code, and the command or output folded to six lines (`Ctrl+O` opens everything).
- **Generative UI.** Agents are encouraged to render interactive cards, tables, tabs, forms, progress bars and action buttons inline in a reply with a fenced `json-render` (or `spec`) block whenever a visual layout makes the answer clearer, drawn with m4code's own shadcn theme tokens and wired to open workspace files, copy snippets or send a follow-up message back into the session. They are also asked to link every file, image and page they mention or make: workspace files and files under your home folder open in the editor, images (screenshots included) show inline, and GitHub issue and pull request links open in the GitHub pane. Every agent gets these instructions, Antigravity included, through its system prompt.
- **Find.** `Ctrl+F` searches the conversation's own words — a folded tool result or a thought counts — and steps match by match, lighting the rows it finds.
- **Only the last word shows.** A turn shows your message, its trace and the agent's latest message, while it works as well as once it is done; a newer message takes the place of the older one, which goes into the trace. Notices sit between two thin lines. Notices and subagent reports stay visible, words written before you steered fold away once the agent has answered the steer, and find in session opens every trace while it looks. Escape in the conversation stops the turn; clicking anywhere keeps your typing in the message box.
- **Approvals and questions.** The agent’s request opens inside the composer. Type your own answer when offered, or pick a numbered option. Use `1-9` to pick or toggle, `Enter` to submit and `Esc` to decline. An answer to a question the agent asked without waiting arrives in the conversation quoting the question, marked as your answer.
- **Queue.** **Up next** lists messages in send order above the composer. Open an image thumbnail to inspect it before sending. Collapse the queue to preview the first message, or expand it to send one now, edit it (images included), or remove it.
- **Sending and reading.** Your message rises into place as you send it, and the reply fades in word by word as it streams. Reduced motion turns both off.
- **Message actions.** Under a user message: copy, edit and rewind, retry with more thinking, retry this turn or with another model, and fork from here. Under an agent message: copy, quote into the composer, and fork.
- **Notices.** Handoffs, context compactions, fresh-session links, usage limits, stops, errors, and subagent reports render as icon-badged visual cards in the timeline. Clicking a subagent card opens its read-only transcript in the split pane beside the conversation.
- **Above the message box.** One line at the top of the box says what your next message meets: a handoff you staged, a usage limit the agent hit and what happens next (paused, carrying on by itself when the window resets, or handing off), a failed turn, or files still uploading. A failed or limited session offers **Retry** there.
- **Checkpoints.** Each turn snapshots the working tree first. **Edit and rewind** on a message takes the conversation back to before it, optionally restoring the files.

### Workspace

- **Right sidebar**: cards for the session's actions, in three groups (the folder: open in an editor, editor mode, open folder; git: commit and push, pull, GitHub; the session: find, continue in a fresh session), its subagents (harness icon, title and the step each is running; done subagents sit under a Done drop-down), linked sessions (sessions linked by an agent or started from each other, clickable to jump straight over or unlink), the GitHub issues and pull requests attached to the session, and its context use.
- **Cross-session tools**: agents can search other sessions across titles, folders and message transcripts, read earlier lines, link related sessions, send messages to another session (optionally waiting for its reply), start or move sessions onto another linked device, switch another session's model or effort, and archive sessions on request.
- **Split pane**: the editor, the GitHub pane and a read-only view of a subagent open in one pane beside the conversation, which keeps most of the width. When the window is too narrow to keep the conversation readable beside them, the sidebar and the split pane open over the conversation instead.
- **Editor**: the project's files in a tree, with what git ignores greyed out (right-click a file or folder to create, rename, delete, cut, copy and paste files, open it, add it to your message, open a terminal there, copy its path, or show it in the file manager), Monaco tabs for files and diffs, `Ctrl+P` to open a file, `Ctrl+S` to save. Open an image from a chat link, the file tree or Quick Open to preview it. Click the image to switch between fit and actual size. SVG tabs also let you edit the source and preview unsaved changes. File tabs stay on the device where you opened them. Renaming or moving a file in the tree keeps unsaved edits. Files get a language server on the host: types on hover, completions, real errors from the project's own config and toolchain, and `F12` to jump to a definition in another file. TypeScript and JavaScript use a bundled server (it needs Node.js); Rust uses `rust-analyzer`, Go `gopls`, Python `pyright-langserver` and C/C++ `clangd`, each from PATH, and the editor says how to install one that is missing. Either sidebar's button leaves the editor.
- **Terminal**: shells on the host in the session's folder, in tabs. Each session keeps its own shells and remembers whether its terminal is open, a shell that exits closes its tab, and a session that moves into a worktree takes its shells with it. Ctrl+J (Cmd+J on macOS) opens and closes it, and Ctrl+C with a selection and Ctrl+V copy and paste. Ctrl+click (Cmd+click on macOS) opens a link. On Windows the shell is PowerShell (PowerShell 7 when installed) unless Settings names another.
- **GitHub**: issues and pull requests for the session's repository, in the split pane (`Ctrl+Shift+G`). Load more results, comment, close or reopen an item, copy its link or title, and check out a pull request locally.
- **Command palette** (`Ctrl+Shift+P`, `Cmd+Shift+P` on macOS) lists every command and its shortcut.

### Other devices

m4code can serve its interface to a browser on your tailnet or local machine. Run `m4code --host`, or choose **Pair a device** under **Settings**, **Devices**: the host shows a QR code and a six-digit code. Scan the QR code with a phone and it opens [code.m4.rocks](https://code.m4.rocks) already paired; on another desktop, choose **Link a desktop** and type the machine's Tailscale name (just `buzzard`, not its full address) and the code. Pairing from a phone needs Tailscale HTTPS on the desktop. **Devices** draws a map of your desktops and paired clients that keeps itself current; click a device for its details. The totals include offline desktops and paired clients, including the current browser. A browser paired with several desktops shows there once, linked to each. Pairing the same browser again replaces its old pairing rather than listing it twice, disconnecting from a desktop revokes this device there, and a desktop that revoked you stays disconnected until you connect again. Linked desktops share their recent sessions with each other, so every client lists the sessions of every desktop, even one it cannot reach: a session on a desktop that is off is marked offline, and one on a desktop a phone cannot open (it lacks Tailscale HTTPS) is marked not connected, with a note in the message box saying why. If you archive or unarchive an offline session, this browser remembers your choice and syncs it when it reconnects to that desktop, unless the session has had new activity. If startup stalls for eight seconds, choose **Reload app** to retry. Settings sits next to the session search box. On phones, pickers sit below their labels with reset buttons beside the labels. On a phone or other small screen, buttons and menu items grow to finger size, and Settings opens full screen as a list of pages.

On a phone, the app opens on the session list; only tapping a notice, the **New session** shortcut or a share opens a session straight away. Tap the back arrow or the × to close a pane and return to the conversation. Tap the back arrow again to see the session list. Folder and external editor shortcuts stay on larger screens. Add m4code to your Home Screen (Safari's **Share**, **Add to Home Screen**; Chrome offers **Install** once) to run it full screen. Turn on **This device** under **Settings**, **Notifications** to hear when a session finishes, fails or needs you, even while the app is closed; on an iPhone this works only in the Home Screen app. A host skips browser and mobile notifications while any connected window is visible. Subagent completions stay out of those notifications too. The app's icon shows how many sessions are waiting on you, and tapping a notice opens its session. Swipe a session right to archive it or left to snooze it; hold it to move it, or hold still to open its menu. Pictures open full screen, where two fingers zoom them and a swipe down closes them. A tap on the title goes to the top of the conversation, and the screen stays on while the open session works. On Android, sharing a link or text to m4code starts a new session with it in the box, and holding the app's icon offers **New session**. Once installed, the app opens without a connection too, and reconnects as soon as it is back in front.

## What it touches

- **Local files and settings**: m4code never sends prompts to a model provider itself and never deletes a transcript. Its data lives in a `v1` folder inside the old app's data folder.
- **Git refs**: in a Git repository, each turn's snapshot is a commit under `refs/m4code-checkpoints/`. Snapshots never touch your index, branches, or stash, though `git log --all` shows them.
- **Network**: the host listens on loopback, or on a Tailscale address when you ask it to. Outbound: GitHub (the GitHub pane, through your own `gh`), npm (the Codex ACP adapter and agent versions), Google (Antigravity versions), GitHub Releases (app updates), Anthropic's usage endpoint (Claude's usage limits, with the sign-in Claude Code already holds), and whatever each agent's CLI contacts. No telemetry.

## Development

Prerequisites: stable Rust, Node.js (version in `.node-version`), the [Vite+](https://viteplus.dev) CLI `vp` (`curl -fsSL https://vite.plus | bash`), [just](https://just.systems), and on Linux the WebKitGTK development packages Tauri needs. `vp` installs the web dependencies with the pnpm version pinned in `package.json`, and the scripts in `scripts/` run on plain `node`.

```sh
just setup    # install the web dependencies
just dev      # the desktop app with live reload, as "m4code Dev"
just appimage # a release AppImage of this checkout, in src-tauri/target/release/bundle/appimage/
just host     # the host alone; `just web` serves the interface against it
just check    # everything CI checks
```

| Path | Contents |
| --- | --- |
| `src-tauri/` | The Rust host, the desktop shell, and the agent adapters |
| `src/` | The React interface |

See [AGENTS.md](AGENTS.md) for the code layout and conventions, and `src-tauri/src/host/CONTRACT.md` for the host's API. `just dev` runs as "m4code Dev", with its own identifier, data folder and `m4code-dev://` link scheme, so it runs alongside an installed m4code without taking over its window, sessions or links. App and standalone-host startup ignore an inherited `M4CODE_DATA_DIR`, so launching development from an agent in the installed app cannot attach to its host. Use `--data <folder>` to explicitly choose another app or host data folder; child helpers still inherit their owning host. That lets you work on m4code from an installed copy of it.

To release, bump `version` in `src-tauri/Cargo.toml` and push a matching `vX.Y.Z` tag. CI publishes a GitHub release with installers for all three systems and the signed update feed that installed copies poll, and deploys the web client to Vercel production. Pushes to `main` no longer deploy production on their own. The workflow needs the secrets `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, `VERCEL_TOKEN`, `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID`.
