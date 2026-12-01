# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Developers using one or more terminal-based coding agents (Claude Code, Codex, OpenCode, Google Antigravity) across active Git repositories on Windows, macOS, and Linux, who want a single native desktop workspace instead of juggling separate terminals, CLIs, and browser wrappers.

## Product Purpose

m4code is a native desktop workspace written in Rust with GPUI that brings Claude Code, Codex, OpenCode, and Google Antigravity sessions into one window over the Agent Client Protocol (ACP), alongside Git worktrees, change review, a built-in LSP editor, a GitHub pane, skills management, and a real PTY shell.

Success for the public website (`web/`): a visiting developer understands within seconds that m4code unifies all four coding agents in one fast native app with mid-chat handoff and cross-agent subagents, trusts its local-first architecture, and downloads the latest release or inspects the repository on GitHub.

## Positioning

One native Rust + GPUI window for every coding agent, with in-place mid-conversation handoff between agents and cross-agent subagent delegation, using your own local CLI logins with zero cloud proxy or telemetry.

## Operating Context

- Desktop app runs locally on Windows (installer with Velopack auto-updates), macOS (universal Apple Silicon + Intel app, ad-hoc signed and not notarized), and Linux (AppImage built on Ubuntu 24.04 with in-place updates).
- Website lives in `web/` (Astro 7, Tailwind CSS v4, Bun, deployed via `@astrojs/vercel`).
- Visitors evaluate developer tools critically: concrete demonstrations, real app screenshots, exact keyboard shortcuts, and clear privacy/network disclosures carry more weight than marketing superlatives.

## Capabilities and Constraints

- **Supported agents over ACP**: Claude Code (`claude` CLI + Claude Agent SDK), Codex (Node + `codex login`), OpenCode (`opencode` on `PATH`), and Google Antigravity (`agy` CLI, signed in).
- **Multi-agent chat and handoff**: Unified composer (model across all enabled agents, effort, `Read-only`/`Auto`/`Full Access` permissions, project, branch/worktree, file and image attachments), mid-conversation in-place handoff (`set_model` or model switch, resuming previous agent sessions), Queue or Steer mid-turn (`Cmd/Ctrl+Enter` flips per message), automatic context compaction at a configurable threshold, inline agent questions, background shells/tasks, plan view (`Ctrl+T`), and session search (`Cmd/Ctrl+F`).
- **Cross-agent subagents**: Shared MCP tools (`spawn_subagent`, `list_subagents`, `send_subagent_message`, `wait_subagent`, `stop_subagent`), permission boundaries (read-only parents cannot grant edits; per-agent cross-harness and edit toggles; isolated read-only Antigravity folder), plus Claude Code native subagents for Codex, OpenCode, and Antigravity.
- **Workspace, Git, and editor**: One-click branch and worktree creation/switching with synced editor and shell; **Review changes** diff against session snapshots (`refs/m4code/`, 20 newest commits) with hunk actions and inline line comments; built-in editor (`Ctrl+Shift+E`) with file tree, tabs, breadcrumbs, syntax highlighting, Git gutter marks, and LSP on `PATH`; real PTY shell (`Ctrl+J` or `Ctrl+\``) that agents never run in; left sidebar with running/recent sessions and 5-hour/7-day usage meters; right sidebar with status, turn outline, subagents, linked sessions, and GitHub issues/PRs with **Ask Agent**; **Settings -> Skills** (`skills.sh`, GitHub repos, global/per-project symlinks).
- **Local-first and honest constraints**: Personal project with rough edges; macOS and Linux lightly tested; macOS build not notarized. Never calls the Anthropic API directly, never deletes transcripts, never logs terminal contents.
- **Required notices**:
  - Anthropic independence disclaimer ("m4code is an independent project. It is not affiliated with, endorsed by, or sponsored by Anthropic. Claude and Claude Code are trademarks of Anthropic.").
  - Antigravity terms note (uses permitted third-party ACP interfaces, headless CLI tasks, and cross-agent subagents around the unmodified runtime; credentials stay with Antigravity).
  - Provider logo attribution (Lobe Icons, MIT license in `assets/LICENSE-LOBE-ICONS`).

## Brand Commitments

- Name: `m4code` (lowercase).
- App icon: `web/public/m4code.svg` / `assets/m4code.png`.
- Creator credit: `@m4rocks` (`https://m4.rocks`), repository `https://github.com/m4rocks/m4code`.
- Direct, concrete, grounded developer prose without AI hype or invented metrics.

## Evidence on Hand

- Real app icon (`assets/m4code.png`, `web/public/m4code.svg`) and provider vector paths (`src/panels/logos.rs` / Lobe Icons MIT).
- Offline screenshot fixture runner (`just screenshot <scenario>` in `src/screenshots.rs`) producing real current-build captures (`home`, `session-done`, `session-events`, `editor`, `review`, `github-wide`, `harnesses`, `usage`, etc.).
- Existing images in `web/public/` (`m4code-window.webp`, `m4code-editor.png`, `m4code-editor-menu.png`, `m4code-settings.png`) are from the older single-agent PTY era ("CLAUDIU") and must be replaced, not reused.
- No third-party testimonials, user counts, or benchmark numbers exist; do not invent any.

## Product Principles

1. **Prove the mechanism, not the hype**: Show real multi-agent chat, mid-thread handoff, subagent delegation, and native workspace controls instead of generic slogans.
2. **Respect the developer's machine**: State clearly what m4code touches locally and over the network, and keep sign-in with the user's own CLIs.
3. **Earn trust with honesty**: Acknowledge personal-project rough edges and macOS notarization status plainly rather than hiding them.
4. **Native speed and craft**: The site should reflect the precision and immediacy of a Rust + GPUI desktop application.
