# AGENTS.md

m4code is a desktop app for running coding agents (Claude Code, Codex, OpenCode, Antigravity and Mistral Vibe) through the user's own
CLIs. A TypeScript **host** (`host/`, run by Node) owns the sessions and talks to each agent over ACP. A React **client**
(`src/`) talks to the host over a single WebSocket, using JSON-RPC 2.0. The Electron window (`electron/`) starts the host
as a child process. `node host/main.ts --host` runs the host alone, for a browser or a paired device. The repository is
`m4rocks/m4code`, and `README.md` is a short overview for new users.

## Where things live

**`host/`** is the TypeScript host, run by Node (`.ts` imports throughout, Effect where it helps). `main.ts` is the entry
point: `--host` serves; `--pair` prints a pairing code and `--update` updates a running host; `--parent` is how a desktop app drives it over stdin/stdout; `--selfcheck`, `--version`,
`--acp --read-only-hook` and `--mcp-title` are the small modes other programs call.

- `CONTRACT.md`: every JSON-RPC method, parameter and wire format between host and client.
- `server/`: HTTP and WebSocket; `auth.ts` holds tokens and pairing.
- `rpc/`: routes JSON-RPC calls to the method areas below.
- `session/` (one actor per thread), `core/` (holds, live state, settings effects), `threads/` (create/resume/worktrees,
  fresh-session continuation), `agents/` (subagents), `bridge/` (sessions that ask other sessions), `jobs.ts`.
- `harness/`: the harness-agnostic core and one adapter per harness (`claude/`, `codex/`, `antigravity/`, `opencode/`,
  `vibe/`). `thread/`: turns ACP updates into conversation entries. `runner` behaviour lives in `session/`.
  - `harness/claude/sdk/`: the TypeScript source of the Node helper Claude runs through, on `@anthropic-ai/claude-agent-sdk`.
    `just claude-sdk` bundles it into `host/harness/claude/helper.mjs`, which ships beside the host; commit both.
- `store/`: SQLite (`db.ts`). Migrations are a list of `("NNNN_name", sql)` pairs in `migrations.ts`, applied in order.
  `settings.ts` is the `Settings` shape the host stores and sends.
- `mcp/`: the MCP server that m4code gives its agents; `texts.ts` holds the instruction texts, `tool-names.ts` the tool groups.
- `hex/`: finds the captures the Hex app finishes and sends them to the session `hex_session` names.
- `peers/`: links between desktops, and what syncs across them (`SHARED_SETTINGS`, `SHARED_THREADS` in `sync.ts`).
- `files/`, `git/`, `github/`, `lsp/`, `terminals/`, `skills/`, `checks/`, `insight/`, `usage/`, `update/`, `architecture/`: the other
  method areas the RPC routes to (files and search, git and worktrees, the GitHub pane, language servers, PTYs, skills,
  check-output distilling, usage/cache suggestions, usage limits, app/server updates, the architecture map).
- `platform/`: the OS glue the host itself needs (shells, finding executables, commands). `write-block.ts` holds an agent's
  writes to its project on macOS; what each agent needs outside it is `files` in its adapter.
- `base/`: small shared pieces (JSON, text, uuid, errors, version).

**`electron/`** is the desktop shell: it starts the host as a child process, loads the client in a window, owns the tray,
window controls, native dialogs and notifications, takes over an existing Tauri install, and checks for, downloads and
installs updates. `electron-builder.yml` packages it (build resources, including `build/icons/`, are in `build/`).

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
  - `architecture/`, `home/`, `intelligence/`, `pairing/`, `setup/`, `subagent/`, `terminal/`.
- `ui/`: shadcn/ui components on `radix-ui` and the AI Elements chat pieces (`message`, `bubble`, `trace`). It also
  holds `theme.css`, with every color token, and `backdrop.tsx`, the one backdrop every overlay uses.
- `components/`: components that several features share. `hooks/`: hooks that several features share. `lib/`: plain
  helpers.
- `platform/`: what differs between the desktop window and a browser tab.
- `protocol/`: the protocol types, edited by hand and shared by the host and the client. When a wire shape changes, change the type here and the host code that produces or reads it together. There is no generator and no drift check.

**Other folders:**

- `scripts/`:
  - `host-edges.ts`: the host import/layering rules (`node scripts/host-edges.ts`).
  - `bench-host.ts`: host startup and streaming benchmark.
  - `bench-remote.ts`: what a phone on a slow link sees, journey by journey, in Chromium (`vp build` first).
  - `bench-interaction.ts`: how long taps and keys take to show, on desktop and a CPU-slowed phone (`vp build` first).
  - `spawn-helper.mjs`: the postinstall step that makes node-pty's macOS spawn helper executable.
- `tests/`:
  - `contract/`: black-box tests driving a real host and the fake agent over the wire (`vp test run --config tests/contract/vitest.config.ts`).
  - `interop/`: this host linked with the last Rust one (beta.4), and opening its data folder. Skipped unless
    `M4CODE_INTEROP_RUST_HOST` and `M4CODE_INTEROP_RUST_FAKE_AGENT` name its binaries.
  - `fake-agent/`: the scripted ACP agent those tests (and local host demos) run against.
- `build/`: packaging scripts (`dev.mjs`, `package.mjs`, `server.mjs` for the Linux server package, `release.mjs`,
  `sign-mac.mjs` (signs a release's Mac app with `mac-certificate.pem`, so macOS keeps its permissions), `takeover.mjs`, `test-feed.mjs`) and
  electron-builder build resources: `icons/` (the app icons) and `installer.nsh`.

## Commands

`just` lists every recipe.

- `just setup`: installs the dependencies (`vp install --frozen-lockfile`).
- `just dev`: runs the desktop app with live reload (`vp run desktop`, which runs the Vite dev server and points Electron at it as "m4code Dev").
- `just host` plus `just web`: run the host alone (`node host/main.ts --host`) and the client in a browser (`vp run dev`).
- `just build`: an unpackaged desktop build in `release/` (`node build/package.mjs --dir`).
- `just check`: runs everything CI runs.
  - Lint: `vp lint .` (Oxlint, which checks the types too).
  - Tests: `vp test run` (the unit, host and browser projects in `vite.config.ts`) and the contract suite (`just contract`).
  - `node scripts/host-edges.ts`: the host import rules.
- The web client's tooling runs through the Vite+ CLI, which drives pnpm. `vp dev`, `vp test` and `vp build` are Vite+'s
  own commands, so the package scripts run as `vp run dev`, `vp run test` and `vp run build`. The scripts in `scripts/`
  run on plain `node`.

## Working here

### Building alongside a running dev app

- If the user has `just dev` running, a second desktop build fights it over the window and its data folder. The dev build
  is its own app beside an installed m4code: name "m4code Dev", app id `rocks.m4.code.dev`, link scheme `m4code-dev`,
  host data folder under `m4code Dev`, tailnet port 8735 instead of 8734, and " (dev)" after its device name.
  Chromium's files live in `<appData>/rocks.m4.code.dev/window`, out of the host's data folder. Keep anything else
  machine-wide apart the same way.
- The contract tests under `tests/contract/` start their own hosts on throwaway ports and data folders, with the fake
  agent, so they never touch a running app's host.

### Running a host to try something

- Run it against the fake agent, with its own data folder:
  `M4CODE_ACP_SERVER="node <repo>/tests/fake-agent/fake-agent.ts" node host/main.ts --host --port <port> --data <temp dir>`.
  The value is split on spaces, so the checkout path must hold no spaces. The contract tests set this up the same way
  in `tests/contract/lib/env.ts`.
- Never point a dev host at the real data folder.
- If you run a throwaway host with real agents (without `M4CODE_ACP_SERVER`), set `M4CODE_NO_TAILSCALE=1` so it never repoints `tailscale serve`.
- The host writes its address and token to `host.json` in the data folder; it does not print the token.
- A new token is issued every time the host starts.
- To point the Vite client at it: `M4CODE_HOST_PORT=<port> vp dev --port <other port>`.

### Host

- Never edit an existing migration in `host/store/migrations.ts`; append a new one. They run once, in order, inside the transaction that records them.
- String counts that must match the wire use code points (`[...text]`) and UTF-8 bytes (`Buffer.byteLength`), not UTF-16 length, where it matters.

### Web client

- The repository does not use a formatter (Prettier or `vp fmt`), so keep the formatting of the code you touch.
- Oxlint runs the React compiler rules, which forbid calling `setState` inside an effect. To make state follow a prop,
  adjust it during render instead.
- Tests import from `vite-plus/test`, not `vitest`; the lint rule `vite-plus/prefer-vite-plus-imports` holds it.
- A test that depends on layout, scrolling or focus is a `*.browser.test.tsx` and runs in Chromium. The others run in
  happy-dom, which gives every element a size of zero. Host, Electron, build and script tests (`host/**/*.test.ts`,
  `electron/**/*.test.ts`, `build/**/*.test.ts`, `scripts/**/*.test.ts`) run in plain Node (the `host` project in
  `vite.config.ts`): real files and processes, no DOM.
- Pressable things get a finger-sized target on small and touch screens from one rule in `theme.css`
  (`--touch-target`). Rely on that rule rather than adding mobile sizes per component. Opt an element out with
  `data-touch="off"`.
- Text sizes, corners, icons and spacing come from the shared steps (`theme.css`), never a pixel value;
  `src/ui/scale.test.ts` holds it. A button in a row or toolbar is `size="compact"`, a choice between a few views is
  `Segmented`, and what stands in the conversation's column takes its edges from `chat/column.ts`.
- Overlays use `backdropClassName` or `<Backdrop>` from `ui/backdrop.tsx`, never a backdrop of their own.

### Commits

- Commit messages are imperative sentences with a plain-prose body.
- Leave `README.md` alone for routine features, bug fixes, UI tweaks, settings, and edge cases. Only update it when install steps, supported agents, top-level capabilities, or dev commands change, and trim or replace existing text instead of appending.
