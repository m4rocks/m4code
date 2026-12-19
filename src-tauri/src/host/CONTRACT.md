# Host ↔ client contract (v1)

Transport: one WebSocket at `GET /ws`, JSON-RPC 2.0. Auth: `?token=<token>` on the upgrade URL, or the
`m4code_token` HttpOnly cookie. The desktop window gets `{ url, token }` from the Tauri command `host_connection`;
a browser served by the host uses same-origin `/ws` with the cookie (visiting `/?token=<t>` once sets it).

Requests: `{"jsonrpc":"2.0","id":N,"method":"<name>","params":{...}}`. Errors: `{"error":{"code":<int>,"message":"...","data":{"code":"<ErrorCode>"}}}`.
Host notifications: `{"jsonrpc":"2.0","method":"event","params":<Event>}` (see `src/protocol/Event.ts`).
Mutating methods accept an optional `commandId` (UUIDv7, client-generated); a retry with the same id returns the first result.

All types are in `src/protocol/*.ts` (generated from `src-tauri/src/protocol/mod.rs`).

| Method | Params | Result |
| --- | --- | --- |
| `host.hello` | `{ clientKind: ClientKind, clientId: string, deviceName: string }` | `Welcome`. The paired device keeps `clientKind` and `clientId`, the id the client gives every host it pairs with |
| `host.visibility` | `{ visible: boolean }` | `null` |
| `threads.get` | `{ id }` | `ThreadDetail`; also subscribes this socket to the thread's `entry`/`truncate`/`state` events |
| `threads.unsubscribe` | `{ id }` | `null` |
| `threads.create` | `CreateThread`, plus optional `autoRole` (`Auto`, or a role: `Think`, `Build`, `Review` or `Quick`) to let Auto pick the harness, model and effort, and `overrideReserve` to pass a protected reserve once | `ThreadSummary`. `worktreeName` starts it in an existing worktree of the project, or makes a new one from `worktreeBase` |
| `threads.rename` | `{ id, title }` | `null` |
| `threads.regenerateTitle` | `{ id }` | `string` (the generated title) |
| `threads.delete` | `{ id }` | `null` |
| `threads.setOption` | `{ id, category, value }` (category from `ConfigOption.category`: `model`, `thought_level`, …) | `null` |
| `threads.setPermission` | `{ id, permission: Permission }` | `null` |
| `threads.setHarness` | `{ id, harness, model?, effort? }` hands the conversation to another harness | `null` |
| `threads.triage` | `{ id, action: "pin"\|"unpin"\|"archive"\|"unarchive"\|"snooze"\|"unsnooze"\|"read"\|"unread"\|"move", until?: number, position?: number }`; `move` sets where the session sorts in the list, on the ms scale of `createdAt` | `null` |
| `threads.interrupt` | `{ id }` stops the running turn | `null` |
| `threads.compact` | `{ id }` | `null` |
| `threads.attachGithub` | `{ id, repo?, pull: boolean, number: number, title?, state? }` attaches a GitHub issue or pull request to the session | `null` |
| `threads.detachGithub` | `{ id, repo?, pull: boolean, number: number }` removes an attached GitHub issue or pull request | `null` |
| `threads.linkSession` | `{ id, targetId }` symmetrically links two sessions so both list each other in the right sidebar | `null` |
| `threads.unlinkSession` | `{ id, targetId }` removes the link between two sessions | `null` |
| `threads.rewind` | `{ id, ordinal, files: boolean }` cuts the conversation back to before turn `ordinal`, and restores files when `files` | `null` |
| `threads.fork` | `{ id, entryIndex }` | `ThreadSummary` |
| `message.send` | `SendMessage` (with optional `handoff` to move to another harness on send, and optional `origin`, of which only `retry` is kept; in an Auto session, optional `autoRole` to switch roles and `overrideReserve`) | `{ queued: boolean }` |
| `queue.remove` | `{ threadId, id }` | `null` |
| `approval.respond` | `{ threadId, requestId, optionId: string \| null }` (null rejects) | `null` |
| `question.respond` | `{ threadId, requestId, answers: Record<string, string \| string[] \| boolean> \| null }` | `null` |
| `projects.add` | `{ path }` | `Project` |
| `projects.remove` | `{ id }` | `null` |
| `projects.update` | `{ id, name?, trusted? }` | `null` |
| `fs.browse` | `{ path?: string }` (under `$HOME`) | `{ path, parent: string \| null, entries: DirEntry[] }` |
| `files.list` | `{ root, path? }` | `DirEntry[]` |
| `files.read` | `{ path }` | `{ text: string \| null, binary: boolean, size: number }` |
| `files.write` | `{ path, text }` | `null` |
| `files.create` | `{ path, dir?: boolean }` | `null`: an empty file, or a folder; `Conflict` when the name is taken |
| `files.rename` | `{ from, to }` | `null`: moves a file or folder (also how a cut is pasted); `Conflict` when `to` exists |
| `files.copy` | `{ from, into }` | `string`: the copy's path, under the first free `name`, `name copy`, `name copy 2`… in `into` |
| `files.delete` | `{ path }` | `null`: a file, or a folder and its contents; a link goes, not its target; `Forbidden` for home, the data folder or a project |
| `files.search` | `{ root, query, limit? }` | `string[]` (paths relative to root) |
| `files.architecture` | `{ root }` | Source snapshot with relative files, definition lines, candidate local imports (TypeScript and JavaScript, Rust, Python, Go, Java and Kotlin, C and C++) and scan limits, plus the project's named `components`, each file's deepest owner (`owners`), the `project` key and any mapping `job` running for it |
| `architecture.derive` | `{ root, component? }` | `null`: the `architecture_model` setting's model names the project's top-level components, or `component`'s sub-components, in the background; `architecture` events carry `running`, then `finished` or `failed`. `Failed` with no model chosen, `Conflict` while the project is being mapped, `NotFound` for an unknown component. Maps are per repository, shared by its worktrees |
| `architecture.rename` | `{ root, component, name }` | `null`; the component is pinned, so mapping again keeps it |
| `architecture.assign` | `{ root, path, component }` | `null`: moves a scanned file or folder into the component, at any level; it stays there through mapping again until moved again |
| `architecture.export` | `{ root }` | `{ path }`: writes the map, with each component's files and dependencies, to `.m4code/architecture.json` under `root` |
| `files.symbols` | `{ root, query, limit? }` | `CodeSymbol[]`: definitions (`fn`, `class`, `struct`, `interface`, `def`, …) whose name holds `query`, exact and prefix matches first |
| `git.status` | `{ cwd }` | `GitStatus` |
| `git.diff` | `{ cwd, path?, staged?: boolean }` | `FileDiff[]` |
| `git.checkpointDiff` | `{ threadId, ordinal }` (changes made during turn `ordinal`) | `FileDiff[]` |
| `git.generateMessage` | `{ cwd }` | `string` |
| `git.commit` | `{ cwd, message, push: boolean }` | `string` (summary) |
| `git.pull` | `{ cwd }` | `string` (summary); fast-forward only |
| `git.push` | `{ cwd }` | `string` |
| `git.createPr` | `{ cwd, title, body, threadId? }` | `string` (URL) |
| `git.branches` | `{ cwd }` | `{ current: string \| null, local: string[] }` |
| `git.switch` | `{ cwd, branch, create: boolean }` | `string` |
| `worktrees.list` | `{ cwd }` | `WorktreeList`: the repository's working trees, the main checkout first, with the sessions in each |
| `worktrees.switch` | `{ threadId, worktree: string, base: WorktreeBase, force: boolean }` | `WorktreeSwitch`. `worktree` is a listed folder, `main`, a worktree's name, a new name, or `""` for a new one with a made-up name. The session restarts there and resumes its conversation. Without `force`, uncommitted files in the old folder answer `uncommitted` and nothing moves |
| `worktrees.inspect` | `{ folder, mainCheckout?: string }` | `WorktreeLeftovers`: what removing it throws away, and a running session still in it |
| `worktrees.remove` | `{ folder, mainCheckout?: string, discard: boolean }` | `string`. Refused while a running session is in it; sessions that were there move to the main checkout |
| `worktrees.stored` | `{}` | `StoredWorktree[]`: the worktree folders in m4code's data folder |
| `worktrees.deleteUnlisted` | `{ folder }` | `string`: deletes a folder in m4code's worktree store that git no longer lists |
| `terminal.open` | `{ cwd, cols, rows }` | `{ id }`; output arrives as `terminal` events (`data` is UTF-8 text), delivered only to the socket that opened the terminal |
| `terminal.input` | `{ id, data }` | `null` |
| `terminal.resize` | `{ id, cols, rows }` | `null` |
| `terminal.close` | `{ id }` | `null` |
| `lsp.start` | `{ root, language }` | `{ id, languages }`: the language server for a Monaco `language` in `root` (TypeScript and JavaScript: the bundled `typescript-language-server`, run with Node; Rust: `rust-analyzer`; Go: `gopls`; Python: `pyright-langserver`; C and C++: `clangd`, each from PATH), with every language it serves. `unsupported` for a language with no server, `not_found` when its program is missing. What it writes arrives as `lsp` events (`message` is one JSON-RPC message), delivered only to the socket that started it; `lspExit` says it ended. It stops with that socket |
| `lsp.send` | `{ id, messages }` | `null`; writes JSON-RPC messages to the server in order. Calls on a socket run concurrently, so a client sends its next batch only after the last one answered. The host fills in `initialize`'s `rootUri` and `workspaceFolders` with `root` |
| `lsp.stop` | `{ id }` | `null` |
| `usage.windows` | `{}` | `UsageWindow[]` |
| `intelligence.session` | `{ id }` | `{ role, reason, hint, effortPinned, effortReason }`: the Auto role a session runs as, why it was chosen, the agent's latest `suggest_role` hint, whether manual effort is pinned, and the latest per-turn effort scaling note (empty/null for a manual session) |
| `intelligence.unpinEffort` | `{ id }` | `true`: clears a manual effort pin on an Auto session so per-turn effort scaling resumes |
| `intelligence.roster` | `{}` | `{ roster, suggested }`: the models Auto picks from, in order, each `{ harness, model, effort, roles }`. While the user has saved none, `suggested` is true and the roster holds their favorite models, or else each enabled agent's first main model and first small one. Small models are tagged `Quick`, the rest `Think`, `Build` and `Review` |
| `intelligence.forecast` | `{}` | one row per usage window: `{ harness, id, held, turns, samples, stale }`. `held` is the points reserved for running Auto sessions, `turns` the expected turns before reset from past activity |
| `intelligence.history` | `{}` | the newest observations (up to 10,000). An observation holds routing metadata and measurements, never prompts or replies |
| `intelligence.feedback` | `{ id }` or `{ threadId, entry }`, plus `feedback`: `Helpful`, `Too shallow`, `Too verbose` or `Missed the point` | `boolean` (whether anything changed) |
| `intelligence.import` | `{ rows }` (an `intelligence.history` export). Rows are validated; unknown keys, bad ids or out-of-range values reject the whole import. Rows merge by id, newest `updated` wins | `boolean` |
| `intelligence.backlog` | `{}` lists, `{ project, task }` approves one read-only background review, `{ remove }` drops one. The queue stays on this device | the queue |
| `settings.get` | `{}` | the environment settings object |
| `settings.set` | `{ path: string, value }` or `{ updates: { path: string, value }[] }` (dot paths into the settings object, applied atomically) | `null` |
| `harness.checkUpdate` | `{ harness: Harness }` | Installed and latest versions and the global installer command, or null if missing. Custom paths have no installer. |
| `harness.config` | `{ harness: Harness }` | `HarnessConfig`: `enabled`, `problem`, `models`, `picked` (`null` = every model on), `delegation` (`on`, `crossHarness`, the adapter's `refusal`), Claude Code's own `claude` settings (Chrome, hidden skills, the pinned `executable` and the one discovery `found`, costly settings), every declared `features` row (available or not, with the refusal) and the provider's `warning` |
| `harness.set` | `{ harness, path: string, value }`, one of the paths that page writes: `enabled_harnesses`, `claude_path`, `chrome_default`, `limits` (the hidden-skills text), `claude_models`, `claude_picked`, `claude_subagents[.on\|.cross_harness\|.edits]`, `custom_subagents[.codex\|.opencode\|.antigravity\|.vibe]`, `custom_subagents.<agent>_cross_harness\|_edits\|_models\|_catalog` | `null`; refuses the last enabled harness, a path another harness owns, an executable that is neither a file nor on the PATH, and a bad skill name |
| `harness.models` | `{ harness, query? }` (`query` filters on every word of the name or id) | `HarnessModelRow[]`: what the adapter offers, then any ticked id it no longer offers, marked `offered: false` |
| `harness.setModels` | `{ harness, picked: string[] }` (empty means every model on, as the page stores an untouched harness) | `null` |
| `harness.install` | `{ harness: Harness, cols?, rows? }` | `HarnessActionTerminal`: starts a PTY running the harness's global installer and refreshes PATH/harnesses on exit |
| `harness.signIn` | `{ harness: Harness, switchAccount?: boolean, cols?, rows? }` | `HarnessActionTerminal`: optionally signs out first when `switchAccount` is true, then starts a PTY running the CLI's interactive sign-in and refreshes harnesses on exit |
| `harness.signOut` | `{ harness: Harness }` | `null`: clears the CLI's saved credentials and refreshes harnesses |
| `harness.doctor` | `{}` | `HarnessInfo[]` as they stand; also asks every enabled harness's adapter for its models and permission modes in the background (a `harnesses` event carries the answers, a failed lookup becomes the harness's `problem`). The host does the same at start and when `enabled_harnesses` or `claude_path` changes |
| `devices.list` | `{}` | `Device[]` |
| `devices.pair` | `{}` | `Pairing` |
| `devices.revoke` | `{ id }` | `null` |
| `push.subscribe` | `{ endpoint, p256dh, auth, vapidPrivate, vapidPublic }`: a paired browser's push subscription and the P-256 VAPID key it made for itself, base64url. The host sends Web Push while no client reports a visible window. It skips `info` and subagent completions | `null` |
| `push.unsubscribe` | `{ endpoint }` | `null` |
| `peers.list` | `{}` | `PeerSummary[]`: directly linked peers and peers discovered transitively through them, each with its clients and its 100 most recent top-level sessions as of the last sync, so any paired client sees the sessions of every desktop in the mesh |
| `peers.link` | `{ address, code }` | `PeerSummary`; links bi-directionally with another host over LAN/Tailscale and syncs shared settings and skills |
| `peers.unlink` | `{ hostId }` | `null`; removes the peer link, revokes its return token, and notifies the peer best-effort |
| `peers.sync` | `{}` | `PeerSummary[]`; triggers an immediate bi-directional settings and skills sync with every linked peer |
| `peers.invite` | `{ hostId }` | `PeerInvite`; asks a linked (or transitively discovered) peer for a fresh one-time pairing code |
| `platform.editors` | `{}` | `EditorChoice[]`: VS Code and Zed with `available`, and which one a click opens |
| `platform.reveal` | `{ path }` | `null`; shows the folder in the machine's file manager |
| `platform.openEditor` | `{ path, editor? }` | `null`; opens the folder in `editor` (else the remembered one) and remembers it |
| `skills.list` | `{ projectId?: string }` | `SkillInfo[]` (enabled reflects `projectId` if given, else global; `globalEnabled` always reflects global) |
| `skills.repo` | `{ projectId }` | `RepoSkillInfo[]`; skills shipped inside the project repository itself |
| `skills.catalog` | `{ query?: string }` | `SkillCatalogEntry[]`; popular skills from `skills.sh` when `query` is empty, else search / GitHub `owner/repo` listing |
| `skills.toggle` | `{ name, enabled, projectId?: string }` | `null`; toggles global or project enablement and syncs symlinks across active harnesses |
| `skills.install` | `{ entry: SkillCatalogEntry, projectId?: string }` | `SkillInfo`; downloads from GitHub, enables in scope, and syncs symlinks |
| `skills.installRepo` | `{ source, projectId?: string }` | `SkillInfo[]`; downloads every `SKILL.md` in `owner/repo`, enables in scope, and syncs symlinks |
| `skills.update` | `{ names: string[] }` | `SkillsUpdateResult`; re-downloads named installed skills, keeps toggles, and syncs symlinks |
| `skills.uninstall` | `{ name }` | `null`; removes the skill from settings, cleans up symlinks everywhere, and deletes stored files |
| `github.repo` | `{ cwd, repo? }` | `GithubRepo`: the folder's `repo` and `info`, plus the `branch` it has out. Every failure says which screen to draw: `Unsupported` = `gh` not installed, `Unauthorized` = not signed in, `NotFound` = not a GitHub repository |
| `github.items` | `{ cwd, repo?, kind: "issues" \| "pulls", state: "open" \| "closed" \| "merged", search?, author?, label?, assignee?, milestone?, after? }` (a qualifier is a plain value; `search` is any further GitHub search text) | `GithubPage`: `{ items: GithubItem[], total, open, closed, next }`, `open`/`closed` counted with the same search |
| `github.detail` | `{ cwd, repo?, number }` | `GithubDetail`: the `item`, its `body`, `reactions`, `timeline: GithubEntry[]`, and for a pull request `pr` (branches, `+`/`−`, checks, reviewers, merge state) and `files` (patches split into lines) |
| `github.comment` | `{ cwd, repo?, number, body }` | `null` |
| `github.setState` | `{ cwd, number, pull, open }` (close or reopen an issue or pull request) | `null` |
| `github.checkout` | `{ cwd, number }` (`gh pr checkout` in the folder) | `string`: the branch it left checked out |

Opening a folder needs the `orchestrate` scope unless the host already works in it: `threads.create` and
`projects.add` take a folder that must exist and must not be a filesystem root, the home folder itself or a system
folder, and a folder outside home becomes a trusted project.

HTTP besides `/ws`:

- `GET /.well-known/m4code/host` → `HostDescriptor` (no auth).
- `POST /pair` with `{ "code": "<six digits>", "name": "<device name>", "peer"?: PeerBacklink, "replaces"?: "<old token>" }` → `{ "token", "hostName", "environmentId", "address" }`. Unauthenticated
  by design: the code is the credential. If `peer` is included, this host automatically links back to it. The device that
  `replaces` (or the `m4code_token` cookie) names is revoked, so a client pairing again is listed once. Several codes can
  be open at once; a wrong guess spends an attempt from each.
- `POST /sync` (orchestrate bearer auth) with `SyncPayload` → `SyncPayload`. Bi-directional LWW merge of shared settings, managed skills, and peer discovery.
  Each host advertises only the peers it links to itself, and a host a sender stops naming is dropped.
- `POST /peer-code` (orchestrate bearer auth) → `PeerInvite`. Issues a fresh pairing code for this host to an already-linked peer.
- `POST /peer-invite` (orchestrate bearer auth) with `{ "hostId", "hops" }` → `PeerInvite`. Transitive peer invite relay (up to 3 hops).
- `POST /peer-unlink` (orchestrate bearer auth) with `{ "environmentId" }` → `{ "ok": true }`. Revokes the caller's token, and removes the peer link when that token is the one the link gave the caller.
- `POST /peer-bridge` (orchestrate bearer auth) with `{ "tool", "args", "origin"?, "fromHarness"?, "fromHost"?, "deadline"? }` → `{ "ok": boolean, "text": string }`. Runs a cross-session MCP bridge action on a linked peer host (listing, searching, reading, starting, messaging, model switching, archiving, or transferring a session across devices).
- `POST /attachments` with the file as the raw body, headers `Content-Type` and `X-File-Name` → `Attachment` JSON. Auth as above.
- `GET /attachments/<id>` → the bytes, with the file name form-encoded in `X-File-Name`.
- `GET /files/image?path=<path>` → an image file under a guarded host path, with `Content-Type` and `Content-Security-Policy: sandbox`.
