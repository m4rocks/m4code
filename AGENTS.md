# AGENTS.md

m4code is a desktop app that runs coding-agent sessions (Claude Code, Codex, OpenCode and Antigravity) around the user's own CLIs. A Rust **host** owns the sessions and talks to agents over ACP; a React **client** talks to the host over one WebSocket. The Tauri window runs the host in-process; `--host` runs it alone for a browser or a paired device. The repository is `m4rocks/m4code`; issue #170 is the design contract.

## Layout

- `src-tauri/`: the one Rust crate (lib `m4code_lib`, bins `m4code` and `fake-agent`).
  - `src/host/`: sessions (`session.rs`, one actor per thread), JSON-RPC routing (`rpc.rs`), HTTP and WebSocket server (`server.rs`), auth and pairing (`auth.rs`), and the method areas in `workers/`, `terminals.rs`, `usage.rs`, `importer.rs`, `bridge.rs`. `CONTRACT.md` lists every method.
  - `src/protocol/`: the wire types. `ts-rs` exports them to `src/protocol/*.ts`.
  - `src/store/db.rs`: SQLite. Migrations are append-only.
  - `src/harness/`: the harness-agnostic core plus one adapter per harness. `src/mcp/`: m4code's MCP server for agents.
  - `src/shell/`: the Tauri window, tray and native dialogs. The only module that sees Tauri, behind the default `gui` feature.
  - `src/bin/fake_agent.rs`: a scripted ACP agent for tests.
- `src/`: the web client. `runtime/` (connection, store, selection, typed `api`), `shell/` (layout, top bar, palette, commands), one folder per feature (`sessions/`, `chat/`, `composer/`, `home/`, `context/`, `editor/`, `terminal/`, `settings/`, `github/`), `ui/` (stock shadcn components and the theme), `platform/` (desktop vs browser).
- `mod/`: the Claude Code plugin m4code installs. `scripts/`: the host demo, module-edge and commit-message checks.

## Commands

`just` lists every recipe. The main ones:

- `just setup` once: installs the web dependencies and the commit-msg hook.
- `just dev`: the desktop app with live reload. `just host` plus `just web`: the host alone and the client in a browser.
- `just check`: everything CI checks. Narrower: `just rust`, `just web-check`, `just protocol-drift`, `just demo`.
- `just protocol` after changing a type in `src-tauri/src/protocol/` or one it re-exports; commit the regenerated `src/protocol/`.

## Things to know

- Cargo runs without the window in checks (`--no-default-features`), so a host module that reaches for Tauri fails to compile. `scripts/module-edges.ts` enforces the rest of the layering.
- `M4CODE_ACP_SERVER=<path to fake-agent>` points every harness at the fake agent and skips harness setup; `scripts/rpc.ts` uses it. Never point a dev host at the real data folder: pass `--data <temp dir>` or set `M4CODE_DATA_DIR`.
- Tagged protocol enums need `rename_all_fields = "camelCase"` as well as `rename_all`, or their fields go out in snake_case.
- The headless and GUI builds share `src-tauri/target/debug/m4code`; whichever built last is the one you run.
- A NUL byte in any `.rs` file fails `source_tests::no_source_file_holds_a_nul_byte`. Write `'\0'` instead.
- The README describes user-visible behavior; update it when that changes.
