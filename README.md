<p align="center">
  <img src="assets/m4code.png" alt="m4code icon" width="72" />
</p>

<h1 align="center">m4code</h1>

<p align="center">
  A native desktop workspace for running Claude Code, Codex, OpenCode, and Google Antigravity in one window.
</p>

<p align="center">
  <a href="https://github.com/m4rocks/m4code/releases/latest">Download latest release</a> ·
  <a href="#supported-agents">Supported agents</a> ·
  <a href="#features">Features</a> ·
  <a href="#development">Development</a>
</p>

---

m4code is a native desktop app written in Rust with [GPUI](https://gpui.rs) for Windows, macOS, and Linux. It runs coding agent sessions over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) alongside a built-in code editor, Git worktree tools, change review, a GitHub pane, and a real shell.

This is a personal project with rough edges. macOS and Linux are lightly tested, and the macOS build is not notarized. Issues and pull requests are welcome.

> **m4code is an independent project. It is not affiliated with, endorsed by, or sponsored by Anthropic.** Claude and Claude Code are trademarks of Anthropic.

## Install

Download a prebuilt binary from [Releases](https://github.com/m4rocks/m4code/releases/latest):

- **Windows**: Installer with automatic updates.
- **macOS**: Universal app (Apple Silicon and Intel). Ad-hoc signed and not notarized.
- **Linux**: AppImage built on Ubuntu 24.04 with in-place updates.

Sign in through the CLI of whichever agents you plan to use. m4code uses your existing local credentials and never asks for API keys or account logins of its own.

## Supported agents

Every session runs in m4code's native chat view over ACP. Open **Settings** and select **Harnesses** to enable or disable agents, pick which models appear in the model selector, and configure subagent and edit permissions.

| Agent | Requirements | Notes |
| --- | --- | --- |
| **Claude Code** | `claude` CLI, Node, npm | Runs through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), installed into m4code's data folder on first run. Uses your `claude` sign-in (subscription, API key, Bedrock, or Vertex) and includes a Claude in Chrome toggle. |
| **Codex** | Node, `codex login` | Runs through its ACP adapter from npm, downloaded on first run. |
| **OpenCode** | `opencode` on `PATH` | Uses the providers configured in OpenCode. |
| **Google Antigravity** | `agy` CLI, signed in | Runs the unmodified CLI through ACP and supports cross-agent subagents. |

> **Antigravity terms note.** Google's [Antigravity terms (§6)](https://antigravity.google/terms) and [FAQ](https://antigravity.google/docs/faq) permit third-party ACP interfaces, headless CLI tasks, cross-agent subagents, and supported extensions around the unmodified runtime. m4code uses these interfaces for sessions, handoffs, rewind, fork, compaction, text generation, and usage refresh. Antigravity credentials stay with its runtime. Using it as a raw model proxy or sharing individual entitlements remains prohibited.

## Features

### Multi-agent chat and handoff

- **Unified composer**: Pick any enabled model across agents, set effort and permission mode (`Read-only`, `Auto`, or `Full Access`), choose a project and branch or worktree, and drag, pick, or paste files and images. Press `Alt+P` (`Option+P` on macOS) in a chat to search models or change effort.
- **In-place handoff**: Pick a model on another agent to hand off the conversation on your next message, or ask the active agent to switch through `set_model`. Returning to a previous agent resumes its saved session and sends only the intervening messages.
- **Queue or steer mid-turn**: Choose in **Settings** under **General** whether messages sent while an agent is working wait in a queue or steer the current turn on agents that support live steering. Press `Cmd/Ctrl+Enter` to swap Queue and Steer for a single message.
- **Context compaction**: Set the global default and context threshold in **Settings** under **General**, then choose On, Off, or Use global setting per session in the right sidebar. When reported context reaches the threshold, m4code runs the agent's native compact command at the next idle boundary while keeping the session.
- **Plans, questions, and background tasks**: Answer agent questions inline with the keyboard or mouse, or type your own answer. Every agent can ask through m4code's `ask_user` tool, which waits for the answer, or `ask_user_async`, which goes on while the question stays open and sends your answer as your next message. Inspect or stop background shells and tasks from chips above the composer, open the plan with `Ctrl+T`, and search chat history and tool output with `Cmd/Ctrl+F`.
- **Formatted thinking steps**: Expand thinking steps to read Markdown, including bold, italics, inline code, links, and lists. Collapsed previews show readable text without the formatting markers.
- **Keyboard shortcuts**: `Esc` stops a turn, double `Esc` edits the last message, `Shift+Tab` cycles permission modes when idle, `Up` recalls message history, and `Shift+Enter` inserts a newline. **Settings** under **Keyboard** lists every binding.

### Cross-agent subagents

- **Shared MCP subagent tools**: Any session can delegate work to another enabled agent using `spawn_subagent`, `list_subagents`, `send_subagent_message`, `wait_subagent`, and `stop_subagent`. Subagents run in the parent's working folder without stealing focus, appear in the right sidebar, and return their report to the parent chat.
- **Permission boundaries**: Stopping a parent stops its children, and a read-only parent cannot grant edit access. **Allow cross-harness subagents** and **Allow edits** in **Settings** under **Harnesses** control which agents can delegate to each other and whether subagents can modify files. Read-only Antigravity subagents run in an isolated folder with a hook that permits only reading and searching.
- **Claude Code native subagents**: Claude Code can also launch Codex, OpenCode, and Antigravity subagents directly through the m4code plugin, each with its own streaming task view, configurable effort, and follow-ups. A Claude Code subagent's call stays running in the chat while it works, even in the background, and shows each step it takes.

### Workspace, Git, and editor

- **Branches and worktrees**: Create branches or spin up worktrees from `main` or the current checkout in one click from the branch chip, inspect or remove external worktrees, and move active sessions between worktrees. The editor and shell follow the session after a worktree switch.
- **Change review and inline comments**: Click **Review changes** to compare the working tree against the latest session snapshot, act on hunks, and comment on lines. You can also select text in chat or lines in the editor to attach quoted comments to your next message.
- **Built-in editor (`Ctrl+Shift+E`)**: File tree, tabs, path breadcrumbs, syntax highlighting, Git gutter marks, and LSP diagnostics, hover, completions, and go-to-definition using language servers already on your `PATH`.
- **Shell panel (`Ctrl+J` or `Ctrl+\``)**: A real PTY shell in the session's folder. Agents never run in the PTY and m4code never types into it.
- **Sidebars and GitHub pane**: The left sidebar tracks running and recent sessions (`Cmd/Ctrl+Z` reopens the last closed session, and you can pick up terminal-started sessions in a folder) alongside usage meters for Claude Code, Codex, and Antigravity. The right sidebar shows session status, turn outline, subagents, linked sessions, and GitHub issues and pull requests with **Ask Agent**.
- **Configurable title and commit generation**: Pick any enabled model in **Settings** under **General** for automatic session titles and **Commit & Push** messages, or keep local summaries.

### Skills

In **Settings** under **Skills**, you can filter installed skills, browse or search `skills.sh`, install single `SKILL.md` packages or full GitHub repositories, update them individually or all at once, and symlink enabled skills globally or per project into each active agent. Repository-local skills (such as `.claude/skills`) appear read-only when scoped to a project.

## What it touches

- **Local files and settings**: m4code never calls the Anthropic API directly, never deletes a transcript, never logs terminal contents, and changes Claude Code's settings only when you flip a switch.
- **Git refs**: In a Git repository, each session keeps its 20 newest working-tree snapshots as commits under `refs/m4code/`. They never touch your index, branches, or stash, though `git log --all` shows them.
- **Network**: GitHub (update checks, the GitHub pane, and installing skills), `skills.sh` (browsing and searching skills), npm (the Claude Agent SDK and Codex ACP adapter), OpenAI (Codex), your configured OpenCode providers, and Google (Antigravity).

## Development

Prerequisites: stable Rust, Visual Studio Build Tools on Windows (or the system libraries GPUI builds against on Linux), and [just](https://just.systems).

```sh
just run               # run the app
just test              # app, bridge, and mod tests
just lint              # clippy with warnings denied
just ci                # build, tests, and web build
just screenshot home   # render the workspace to target/screenshots/home.png
```

| Path | Contents |
| --- | --- |
| `src/` | Rust and GPUI desktop app |
| `vendor/gpui-base/` | Patched copy of the editor crate (`Cargo.toml` documents the patch) |
| `mod/` | Claude Code plugin loaded by each session |
| `bridge/` | Node bridge that runs Claude Code sessions through the Claude Agent SDK |

See [AGENTS.md](AGENTS.md) for the code layout, commands, and visual testing fixtures. Debug builds store data in a separate folder so they can run alongside an installed release.

To release, bump `version` in `Cargo.toml` and push a `vX.Y.Z` tag.

### Mobile companion

The mobile companion is an installable Preact SPA for open chat sessions. Read and send messages, answer approvals and questions, change models, effort and permissions, create or switch worktrees, and inspect session actions and status. Agents and Git operations run on your computer. Keep m4code running and the computer awake; minimizing the desktop window is supported. Quitting m4code stops remote access. The mobile app has no editor, terminal, or GitHub panel.

With Inline UI enabled for a session, agent replies can show interactive cards, diagrams and charts on your phone. Card buttons that send text use the current session and leave your draft alone. Buttons that open workspace files require the desktop editor.

1. Install Tailscale on your computer and phone and sign both in to the same tailnet. Turn on HTTPS certificates for the tailnet in the Tailscale admin console (**DNS → HTTPS Certificates**). Limit access to the computer with your tailnet's access policy.
2. In m4code, open **Settings → Remote access** and choose **Enable remote access**. m4code finds this computer's tailnet name and runs `tailscale serve --bg --https=8734 http://127.0.0.1:8734`. The address is `https://<computer>.<tailnet>.ts.net:8734`. A Serve setup you already have on port 443 is left alone. The local server listens only on `127.0.0.1:8734`. Disabling remote access turns the Serve entry off again.
3. On Linux, Tailscale only lets root change Serve by default. If Settings asks for permission, run `sudo tailscale set --operator=$USER` once, then enable again.
4. Open that address on your phone. On iPhone, use **Share → Add to Home Screen**. On Android, choose **Install app** in your browser. Open the installed app before pairing.
5. Generate a pairing code in desktop settings and enter its six digits inside the installed app. A code expires after five minutes, works once, and stops working after five wrong tries. Desktop settings lists paired devices and lets you revoke them.
6. Use the bell button in the mobile app to enable notifications. On iPhone, notifications require a Home Screen installation on iOS 16.4 or newer and permission granted from the app.

Session commands require a live Tailscale connection. When the computer cannot be reached, the app shows an offline screen that retries on its own and has a **Try again** button. Notifications use encrypted Web Push through your browser's push provider and need outbound Internet access from the computer. The lock-screen message is generic; it contains no conversation text or tool arguments. A notification can arrive when Tailscale is disconnected, but you must reconnect to open the session or answer. OS delivery is best effort, and a sleeping/offline computer cannot send alerts.

Drafts are saved separately on each device. The service worker caches the app shell, not session history or API responses. The mobile device menu can clear local drafts or unpair. Revocation prevents future access but cannot erase an offline device's stored drafts or recall an already queued push. A new tailnet name or address requires pairing and notification enrollment at the new address.

Mobile controls follow the connected agent's capabilities. Permission and worktree changes wait for idle work; worktree switches preserve the conversation and warn before leaving uncommitted changes behind. Long operations show progress and errors on the phone. Commands are never queued for offline replay. If a response is lost, use **Check previous request** to reuse its request ID. After a host restart, inspect current session state before repeating an uncertain action.

For development, `just build` and `just run` build the mobile assets before compiling Rust. Node 24+ is required only to build the SPA, not to run an installed m4code. For direct Cargo builds, first run `just mobile-build`. `just mobile-test` runs the frontend tests after the build; install Chromium once with `cd mobile && npx playwright install chromium`. `npm --prefix mobile run dev` provides frontend hot reload. Start m4code with `M4CODE_REMOTE_ORIGIN=http://localhost:5173` for that loopback-only workflow; it skips Tailscale. The API uses full current snapshots over SSE, so reconnects recover without depending on an old event buffer.
