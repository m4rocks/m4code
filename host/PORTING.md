# Porting rules (deleted before the PR)

The Rust source is the specification: `git show dbe293bb:src-tauri/src/<file>` (also still in `src-tauri/`). Behavior, texts, limits,
timings, ordering and wire formats stay exactly the same. A real bug or odd behavior in the Rust is NOT carried over: fix it, test the fix and list it in your report.
If something is clearly wrong or slow, say so in the report; change it only when your task says you may.

## Order of work
1. Port the module's Rust tests first, to `*.test.ts` beside the new file. Same cases, same expected values.
2. Write the module until they pass. Add tests for rules the Rust tests miss: refusals, boundaries, order, exact texts.
3. Break at least one rule per file by hand and check that a test notices. Restore it.

## Layout
- A Rust module becomes a file or folder with the same name in kebab-case: `git/worktree.rs` -> `host/git/worktree.ts`. Split files over
  about 600 lines by concern. No barrel files.
- Wire types come from `@/protocol/*` (generated from Rust, so already right). Never redefine one.
- Host code imports with relative paths ending in `.ts`. It never imports from `src/` except `@/protocol/*`.
- Runtime is Node 24. TypeScript is erasable only: no enums, no parameter properties, no namespaces. No new dependencies.

## Style
- Pure logic is plain functions on plain readonly data. Do not wrap it in Effect.
- Anything that waits, can fail, or holds a resource returns an `Effect`. `Result<T, String>` -> `Effect<T, Failure>`;
  `Result<T, RpcError>` -> `Effect<T, RpcError>` (`host/base/errors.ts`). `Option<T>` -> `T | null`, matching the wire.
- Small blocking calls that Rust made synchronously stay synchronous plain functions (SQLite, a stat, reading a small file). Folder
  walks, big files and every process are asynchronous. Never `spawnSync`, `execSync` or a synchronous walk.
- Processes only through `host/platform/command.ts`.
- Time in Effect code uses `Effect.sleep` and `Clock`, so tests use `TestClock` and never wait. No timers left running after a scope closes.
- Untrusted input (client params, files, program output) is decoded once at the edge, with `Schema` or a small hand-written check, and kept
  as typed values after that. Unknown JSON is `unknown`, never `any`.
- Effect is 4.2.1: `Context.Service`, `Effect.fn`, `Effect.gen`, `Effect.callback`, `Effect.forkScoped`, `Queue`, `PubSub`, `Schema`. Read the
  `.d.ts` files in `node_modules/effect/dist` rather than remembering version 3. Never import `effect/unstable/*`.
- JSON objects keep key order (`serde_json` ran with `preserve_order`). Rust integers over 2^53 do not occur; timestamps are ms numbers.
- Strings: Rust counts `chars()` as code points and `len()` as UTF-8 bytes. Use `[...text]` and `Buffer.byteLength` where it matters.
- Comments say why, in plain words, and carry over the Rust comment when it still applies. No "ported from" notes.

## Tests
- Import from `vite-plus/test`. Real temporary folders and real `git`; nothing mocked but the network and the clock.
- Run only yours: `vp test run --project host host/<area>`. Lint and types: `vp lint host/<area>`. Both must be clean.
- Windows is a first-class target: CRLF, drive letters, case-insensitive paths, long paths, locked files.
