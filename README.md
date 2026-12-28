<p align="center">
  <img src="assets/m4code.png" alt="m4code icon" width="72" />
</p>

<h1 align="center">m4code</h1>

<p align="center">
  A desktop workspace for running Claude Code, Codex, OpenCode, Google Antigravity, and Mistral Vibe side by side.
</p>

<p align="center">
  <a href="https://github.com/m4rocks/m4code/releases">Releases</a> ·
  <a href="#supported-agents">Supported agents</a> ·
  <a href="#features">Features</a> ·
  <a href="#development">Development</a>
</p>

---

m4code runs coding-agent sessions around the CLIs you already use over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP). A TypeScript host owns the sessions, and an [Electron](https://www.electronjs.org) window with a React interface talks to it over one WebSocket. Because the host owns the sessions, closing the window leaves them running, and paired devices can watch and drive the same sessions.

Version 1.0 is in beta. Upgrading from the earlier Tauri desktop app takes over your existing install automatically.

> **m4code is an independent project. It is not affiliated with, endorsed by, or sponsored by Anthropic.** Claude and Claude Code are trademarks of Anthropic.

## Install

Each release includes a Windows installer and a macOS Apple Silicon app (`.app.tar.gz`). Unpack the macOS archive and move m4code to Applications. Neither build is code-signed, so your system warns on first launch. Installed apps check for new releases in the background and ask before restarting.

Sign in through the CLI of each agent you plan to use. m4code uses your existing local credentials and never asks for API keys or account logins of its own.

### Linux server

There is no desktop app for Linux. Each release ships `m4code-server` for x64 and arm64 Linux (Ubuntu 22.04, Debian 12, or newer), bundling the host and its own Node.js for a VM or home server. Install [Tailscale](https://tailscale.com/download/linux), Git, and the agent CLIs you want, then sign in on that machine.

```sh
sudo tailscale up
sudo tailscale set --operator=$USER   # lets m4code set up Tailscale HTTPS, which phones and browsers need
curl -LO https://github.com/m4rocks/m4code/releases/download/vX.Y.Z/m4code-server_X.Y.Z_linux-x64.tar.gz
tar -xzf m4code-server_X.Y.Z_linux-x64.tar.gz -C ~
loginctl enable-linger                      # keeps your services running while you are signed out
~/m4code-server/bin/m4code-server service   # runs it as a systemd user service
~/m4code-server/bin/m4code-server pair      # prints a pairing code
```

Pair the server from a desktop under **Settings**, **Devices** using **Join with a code** and the server's Tailscale name. Choose **Controlled only** so the server cannot control your other computers. Update a running service with `~/m4code-server/bin/m4code-server update` or from a paired desktop.

## Supported agents

| Agent | Requirements | Notes |
| --- | --- | --- |
| **Claude Code** | `claude` CLI, Node 22+ | Runs through the Claude Agent SDK. Keeps your sign-in, plugins, and settings. |
| **Codex** | Node, `codex login` | Runs through its ACP adapter from npm, downloaded on first run. |
| **OpenCode** | `opencode` on `PATH` | Uses the providers configured in OpenCode. |
| **Google Antigravity** | `agy` CLI, signed in | Runs the unmodified CLI through ACP. |
| **Mistral Vibe** | [Vibe CLI](https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides) with `vibe-acp` on `PATH` | Run `vibe --setup` to sign in. Uses your configured models and skills. |

You only need one agent to start. Install CLIs, sign in, pick which models appear, and set defaults and cross-agent delegation in **Settings** under **Agents**.

> **Antigravity terms note.** Google's [Antigravity terms (§6)](https://antigravity.google/terms) and [FAQ](https://antigravity.google/docs/faq) permit third-party ACP interfaces and headless CLI tasks around the unmodified runtime. Antigravity credentials stay with its runtime. Using it as a raw model proxy or sharing individual entitlements remains prohibited.

## Features

### Sessions

- **Persistent sessions.** Sessions stay ordered in one sidebar with live status, snooze, close, pin, fork, and compact actions. Closing the window keeps agents running in the tray, and **Auto-resume on startup** continues active sessions after a restart.
- **Usage limits and pacing.** The sidebar footer tracks each agent's tightest usage window and spending pace. When an agent hits a limit, sessions can pause, resume at reset, or hand off to another agent.
- **Subagents and cross-session tools.** Agents can delegate parallel work or read-only reviews to other enabled agents, search and read other sessions, and link related threads. Subagent cards open in a split pane beside the chat.
- **Centralized updates.** View and update m4code and installed agent CLIs across linked devices from **Settings** under **Updates**, deferring restarts while sessions are working.

### Chat

- **Composer.** Enter sends. While an agent works, Enter steers the turn and `Ctrl+Enter` (`Cmd+Enter` on macOS) queues messages. Type `/` for commands, `@` for files or sessions, and paste or drop images.
- **Controls.** Pick the agent, model, thinking effort, permission mode, project, and Git branch or worktree under the message box. Starred models pin to Favorites across devices.
- **Timeline.** Tool calls and thoughts fold into compact work groups while keeping messages, tables, inline widgets, images, and approvals in order. Press `Ctrl+F` to search the conversation, including folded output.
- **Checkpoints and rewind.** Each turn snapshots the working tree before running. Edit and rewind any message to restore the conversation and optionally its files.

### Workspace

- **Editor and review.** Browse files in a tree, open Monaco tabs (`Ctrl+P` to open, `Ctrl+S` to save) with language-server diagnostics and `F12` definitions, and review, comment on, revert, or commit uncommitted changes.
- **GitHub pane.** Search and filter issues and pull requests (`Ctrl+Shift+G`), comment, review, rerun checks, resolve conflicts, and merge without leaving the app.
- **Architecture map.** Scan a repository locally to map its components and import edges, explore dependencies, and ask an agent about selected files or lines.
- **Terminal and palette.** Each session keeps its own host terminals (`Ctrl+J`, or `Cmd+J` on macOS). Press `Ctrl+Shift+P` (`Cmd+Shift+P` on macOS) to jump between sessions or run any command.

### Other devices

- **Remote access.** Pair phones, browsers, or other desktops over Tailscale using a QR code or six-digit code from **Settings** under **Devices**. Paired clients open [code.m4.rocks](https://code.m4.rocks) to watch and drive sessions live.
- **Device network.** Linked computers share recent sessions, settings, and skills. Set a computer or server to **Controlled only** so full-access devices can control it while keeping its changes local.
- **Mobile and handoff.** Move a session to another linked computer from the device picker, read cached conversations offline, and receive push notifications when a session finishes or needs input.

## What it touches

- **Local files and settings.** m4code never sends prompts to a model provider directly and never deletes a transcript. Its data lives in a `v1` folder inside the app data directory, or `~/.local/share/m4code` on Linux.
- **Git refs.** Each turn's snapshot is a commit under `refs/m4code/`, removed when you delete the session. Snapshots never touch your index, branches, or stash.
- **Network.** The host listens on loopback or your Tailscale address. Outbound traffic goes to GitHub (`gh`), npm, PyPI, Google, GitHub Releases, provider usage endpoints using your existing CLI sign-ins, and whatever each agent's CLI contacts. No telemetry.

## Development

Prerequisites are Node.js (version in `.node-version`), the [Vite+](https://viteplus.dev) CLI `vp` (`curl -fsSL https://vite.plus | bash`), and [just](https://just.systems).

```sh
just setup    # install the dependencies
just dev      # the desktop app with live reload, as "m4code Dev"
just host     # the host alone; `just web` serves the interface against it
just check    # everything CI checks
```

| Path | Contents |
| --- | --- |
| `host/` | TypeScript host, agent adapters, SQLite store, MCP server, and `host/CONTRACT.md` |
| `electron/` | Electron desktop shell |
| `src/` | React web client |
| `tests/` | Contract tests and the fake ACP agent they drive |
| `build/` | Desktop and Linux server packaging scripts and icons |

See [AGENTS.md](AGENTS.md) for the code layout and conventions, and [host/CONTRACT.md](host/CONTRACT.md) for the host API. `just dev` runs as "m4code Dev" with its own data folder and `m4code-dev://` link scheme, so it runs beside an installed m4code without colliding.

To release, bump `version` in `package.json` and push a matching `vX.Y.Z` tag. CI publishes the desktop and Linux server packages with the signed update feed and deploys the web client to Vercel.
