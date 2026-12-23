# AGENTS.md

m4code is a desktop app for running coding agents (Claude Code, Codex, OpenCode and Antigravity) through the user's own
CLIs. A Rust **host** owns the sessions and talks to each agent over ACP. A React **client** talks to the host over a
single WebSocket, using JSON-RPC 2.0. The Tauri window runs the host in the same process. `m4code --host` runs the host
alone, for a browser or a paired device. The repository is `m4rocks/m4code`, and `README.md` describes what users see.

## Where things live

**`src-tauri/`** is one crate: the library `m4code_lib` plus the binaries `m4code` and `fake-agent`.

- `host/`: the server.
  - `session.rs`: one actor per thread.
  - `rpc.rs`: routes JSON-RPC calls. `CONTRACT.md` lists every method.
  - `server.rs`: HTTP and WebSocket.
  - `auth.rs`: tokens and pairing.
  - `peers.rs`: links between desktops.
  - `usage.rs`: usage limits.
  - `bridge.rs`: sessions that ask other sessions.
  - `fresh.rs`: continuing in a fresh session.
  - `workers/`: the other method areas: files, git, harnesses, jobs, the GitHub pane.
- `harness/`: the harness-agnostic core and one adapter per harness.
  - `thread.rs`: turns ACP updates into conversation entries.
  - `runner/`: drives a session.
  - `claude/`, `codex/`, `antigravity/`, `opencode.rs`: the adapters.
  - `claude/sdk/`: the TypeScript source of the Node helper Claude runs through, on `@anthropic-ai/claude-agent-sdk`.
    `just claude-sdk` bundles it into `claude/helper.mjs`, which the binary embeds; commit both.
- `protocol/`: the wire types. ts-rs exports them to `src/protocol/*.ts`, and the exported files are committed.
- `store/db.rs`: SQLite. Migrations are a list of `("NNNN_name", sql)` pairs, applied in order.
- `mcp/`: the MCP server that m4code gives its agents.
- `shell/`: the Tauri window, tray and native dialogs. It is the only module that sees Tauri, behind the default `gui` feature.
- `bin/fake_agent.rs`: a scripted ACP agent for tests and demos.

**`src/`** is the web client.

- `runtime/`: the connection, the zustand store, selection, the typed `api`, pending sends, and saved hosts.
- `shell/`: the window frame: `Shell.tsx`, the top bar, the pane layout and `RightOverlay`. The right column and the
  editor dock beside the chat while the window has room for both (`Shell.tsx`); otherwise they open over the chat as a
  `RightOverlay`.
  - `shell/commands/`: the command registry (`registry.ts`), the palette and the keybindings.
- One folder per feature. A feature's top-level component sits at its root, and a feature with many files groups them
  in subfolders:
  - `sessions/`: the left sidebar (`SessionsPanel.tsx`), its list and rows, and the usage footer.
  - `chat/`: the conversation (`ChatView.tsx`).
    - `timeline/`: the virtualized timeline, its rows, and the turn fold.
    - `message/`: a message's buttons, retry and rewind.
    - `markdown/`: rendering an agent's markdown, code and diffs.
    - `find/`: find in session.
    - `dock/`: what sits above the composer (the queue and pending requests).
    - `parts.tsx` holds small pieces that several of these share.
  - `composer/`: the message box (`Composer.tsx`).
    - `editor/`: the TipTap editor.
    - `chips/`: the chips and pickers under the box.
  - `context/`: the right sidebar (`ContextPanel.tsx`).
  - `editor/`: the Monaco pane, with its file and diff tabs in `tabs/`.
  - `settings/`: the dialog, the one-file sections at its root, and `harness/`, `skills/` and `devices/`.
  - `github/`: the GitHub pane (`GithubView.tsx`) and its list. `detail/` holds an open item: its conversation, tabs,
    properties, and the dock with what can be done to it.
  - `home/`, `terminal/`, `pairing/`.
- `ui/`: shadcn/ui components on `radix-ui` and the AI Elements chat pieces (`message`, `bubble`, `trace`). It also
  holds `theme.css`, with every color token, and `backdrop.tsx`, the one backdrop every overlay uses.
- `components/`: components that several features share. `hooks/`: hooks that several features share. `lib/`: plain
  helpers.
- `platform/`: what differs between the desktop window and a browser tab.
- `protocol/`: generated. Never edit it by hand.

**Other folders:**

- `scripts/`:
  - `rpc.ts`: the host demo.
  - `module-edges.ts`: the Rust layering rules.

## Commands

`just` lists every recipe.

- `just setup`: installs the web dependencies.
- `just dev`: runs the desktop app with live reload.
- `just host` plus `just web`: run the host alone and the client in a browser.
- `just check`: runs everything CI runs.
  - Rust: clippy with `-D warnings` and the tests, both without the `gui` feature.
  - Web: lint (Oxlint, which checks the types too) and the tests (Vitest through Vite+).
  - The protocol drift check, the host demo and the module-edge rules.
- `just protocol`: regenerates `src/protocol/` after any change to a type in `src-tauri/src/protocol/`.
- The web client's tooling runs through the Vite+ CLI, which drives pnpm. `vp dev`, `vp test` and `vp build` are Vite+'s
  own commands, so the package scripts run as `vp run dev`, `vp run test` and `vp run build`. The scripts in `scripts/`
  run on plain `node`.

## Working here

### Building alongside a running dev app

- If the user has `just dev` running, build in a separate target with `CARGO_TARGET_DIR=<temp dir>`. Building into
  `src-tauri/target` fights the running app over its binary.
- A debug build is its own app beside an installed m4code (`datadir::DEV`): its own name, identifier, link scheme and
  data folder, tailnet port 8735 instead of 8734 (for its listener and `tailscale serve`), and " (dev)" after its
  device name. Keep anything else machine-wide apart the same way.
- The headless build and the GUI build share `src-tauri/target/debug/m4code`. Whichever was built last is the one that runs.
- `scripts/rpc.ts` expects its binaries in `src-tauri/target/debug`.

### Running a host to try something

- Run it against the fake agent, with its own data folder:
  `M4CODE_ACP_SERVER=<fake-agent> m4code --host --port <port> --data <temp dir>`.
- Never point a dev host at the real data folder.
- The host writes its address and token to `host.json` in the data folder; it does not print the token.
- A new token is issued every time the host starts.
- To point the Vite client at it: `M4CODE_HOST_PORT=<port> vp dev --port <other port>`.

### Rust

- Tagged protocol enums need `rename_all_fields = "camelCase"` as well as `rename_all`. Without it, their fields go out
  in snake_case.
- Never edit an existing migration; append a new one.
- A NUL byte in any `.rs` file fails a source test. Write `'\0'` instead.

### Web client

- The repository does not use a formatter (Prettier or `vp fmt`), so keep the formatting of the code you touch.
- Oxlint runs the React compiler rules, which forbid calling `setState` inside an effect. To make state follow a prop,
  adjust it during render instead.
- Tests import from `vite-plus/test`, not `vitest`; the lint rule `vite-plus/prefer-vite-plus-imports` holds it.
- A test that depends on layout, scrolling or focus is a `*.browser.test.tsx` and runs in Chromium. The others run in
  happy-dom, which gives every element a size of zero.
- Pressable things get a finger-sized target on small and touch screens from one rule in `theme.css`
  (`--touch-target`). Rely on that rule rather than adding mobile sizes per component. Opt an element out with
  `data-touch="off"`.
- Overlays use `backdropClassName` or `<Backdrop>` from `ui/backdrop.tsx`, never a backdrop of their own.

### Commits

- Commit messages are imperative sentences with a plain-prose body.
- Update `README.md` when behavior a user can see changes.
