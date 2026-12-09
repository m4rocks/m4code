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

Version 1.0 is a rewrite of the earlier GPUI app and is in alpha. It installs next to the old app under a new identity, and it can import the old app's projects and sessions. The old app stays on the [`legacy-gpui`](https://github.com/m4rocks/m4code/tree/legacy-gpui) branch.

> **m4code is an independent project. It is not affiliated with, endorsed by, or sponsored by Anthropic.** Claude and Claude Code are trademarks of Anthropic.

## Install

Installers for Windows, macOS, and Linux are attached to each release. They are not signed, so your system warns on first launch.

Sign in through the CLI of each agent you plan to use. m4code uses your existing local credentials and never asks for API keys or account logins of its own.

## Supported agents

| Agent | Requirements | Notes |
| --- | --- | --- |
| **Claude Code** | `claude` CLI, plus `claude-agent-acp` or Node 22+ and npm | Runs through [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp). Keeps your `claude` sign-in, plugins, and settings. |
| **Codex** | Node, `codex login` | Runs through its ACP adapter from npm, downloaded on first run. |
| **OpenCode** | `opencode` on `PATH` | Uses the providers configured in OpenCode. |
| **Google Antigravity** | `agy` CLI, signed in | Runs the unmodified CLI through ACP. |

Turn agents on or off, and pick defaults for model, effort, and permission mode, in **Settings** under **Harnesses**.

> **Antigravity terms note.** Google's [Antigravity terms (§6)](https://antigravity.google/terms) and [FAQ](https://antigravity.google/docs/faq) permit third-party ACP interfaces and headless CLI tasks around the unmodified runtime. Antigravity credentials stay with its runtime. Using it as a raw model proxy or sharing individual entitlements remains prohibited.

## Features

### Sessions

- **One list, grouped by project.** Working, waiting, idle, and failed sessions all stay in view. Only snoozed and archived sessions fold away at the bottom. Right-click a session to rename, pin, snooze, archive, fork, review, compact, or delete it.
- **Sessions outlive the window.** Closing the window keeps m4code in the tray and the agents running. Quitting asks first and names the sessions it would stop. Where the desktop shows no tray, closing asks whether to keep running.
- **Usage limits.** When an agent hits its limit, the session can pause, resume by itself when the window resets, or hand the conversation to another agent. Choose once for every session in **Settings** under **General**.
- **Scheduled prompts** start a session, or continue one, at a set time or on a repeat.

### Chat

- **Composer.** Enter sends. While the agent works, Enter queues the message and `Ctrl+Enter` (`Cmd+Enter` on macOS) steers the current turn. Type `/` for the agent's commands and `@` to mention a file. Paste, drop, or pick images and files.
- **One options button** under the box holds the agent and model, thinking level, the agent's own modes, permission mode, and attachments. A new session also picks its project there, and whether it runs in a worktree or as a side chat.
- **Timeline.** Tool calls fold into compact work groups with their diffs and output. Approvals and questions are answered inline.
- **Message actions.** Copy, quote into the composer, retry, retry with more thinking, fork from here, and edit and rewind a message.
- **Checkpoints.** Each turn snapshots the working tree first. View what a turn changed, or rewind the conversation to before it, from **Turns** in the right sidebar, optionally restoring the files.
- **Review.** Start a reviewer agent on the session's changes from the session menu or the command palette.

### Workspace

- **Right sidebar**: the agent's plan, changed files with commit, push, and pull request, the session's turns, usage windows and spend, and session settings.
- **Editor**: Monaco tabs for files and diffs, `Ctrl+P` to open a file, `Ctrl+S` to save.
- **Terminal**: shells on the host in the session's folder, in tabs.
- **GitHub**: issues and pull requests for the session's repository (`Ctrl+Shift+G`).
- **Command palette** (`Ctrl+Shift+P`, `Cmd+Shift+P` on macOS) lists every command and its shortcut.

### Other devices

m4code can serve its interface to a browser on your tailnet or local machine. Run `m4code --host`, or pair from **Settings** under **Devices**: the host shows a six-digit code, and the browser asks for it once.

### Importing from the old app

On first launch, Home offers to import the projects and sessions of the GPUI app. The import reads the old app's files and never changes them. Imported Claude Code sessions resume their original transcripts.

## What it touches

- **Local files and settings**: m4code never calls a model provider's API directly and never deletes a transcript. Its data lives in a `v1` folder inside the old app's data folder.
- **Git refs**: in a Git repository, each turn's snapshot is a commit under `refs/m4code-checkpoints/`. Snapshots never touch your index, branches, or stash, though `git log --all` shows them.
- **Network**: the host listens on loopback, or on a Tailscale address when you ask it to. Outbound: GitHub (the GitHub dialog and pull requests), npm (the Claude and Codex ACP adapters), and whatever each agent's CLI contacts. No telemetry.

## Development

Prerequisites: stable Rust, [bun](https://bun.sh) (version in `.bun-version`), [just](https://just.systems), and on Linux the WebKitGTK development packages Tauri needs.

```sh
just setup    # install the web dependencies and the commit-msg hook
just dev      # the desktop app with live reload
just host     # the host alone; `just web` serves the interface against it
just check    # everything CI checks
```

| Path | Contents |
| --- | --- |
| `src-tauri/` | The Rust host, the desktop shell, and the agent adapters |
| `src/` | The React interface |
| `mod/` | The Claude Code plugin loaded by each Claude session |

See [AGENTS.md](AGENTS.md) for the code layout and conventions, and `src-tauri/src/host/CONTRACT.md` for the host's API. Debug builds keep their data in a separate folder, so they can run alongside an installed release.

To release, bump `version` in `src-tauri/Cargo.toml` and push a `vX.Y.Z` tag. CI builds a draft release with installers for all three systems.
