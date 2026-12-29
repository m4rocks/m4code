# Host ↔ client contract (v1)

Transport: one WebSocket at `GET /ws?protocol=2`, JSON-RPC 2.0. The upgrade requires the current `protocol` version;
a mismatch gets HTTP 426 with `Update m4code`. Auth: `?token=<token>` on the upgrade URL, or the
`m4code_token` HttpOnly cookie. The desktop window gets `{ url, token }` through the platform seam (`src/platform/`);
a browser served by the host uses same-origin `/ws` with the cookie (visiting `/?token=<t>` once sets it).

Requests: `{"jsonrpc":"2.0","id":N,"method":"<name>","params":{...}}`. Errors: `{"error":{"code":<int>,"message":"...","data":{"code":"<ErrorCode>"}}}`.
Host notifications: `{"jsonrpc":"2.0","method":"event","params":<Event>}` (see `src/protocol/Event.ts`).
Each socket takes events as fast as it can read them. While one waits, a newer copy of the same entry, session row or
thread state takes its place, so a slow client gets the latest rather than every step. An event that comes
before the `Welcome` with a `seq` above `Welcome.seq` is newer than what the welcome says.
Mutating methods accept an optional `commandId` (UUIDv7, client-generated); a retry with the same id returns the first result.

`HarnessInfo.signedOut` is set exactly when the harness's latest sign-in reading says `authenticated: false`; a `harnesses` event carries it. When a session, request or model lookup is turned away for authentication, the host drops the cached reading, re-reads the sign-in and republishes — an MCP server's 401 changes nothing, and only a reading that itself says signed out blocks. While `signedOut` is set, the user's own actions refuse new work for that harness with `unauthorized` and its sign-in hint, before anything is queued or a session is started: `threads.create` (with a first message), `message.send` (sent, steered or handed off), `threads.setHarness` and `threads.continueFresh`. Before refusing, the host re-reads the sign-in once (the user may have signed in outside m4code); a reading that says nothing never blocks. A harness whose adapter declares its sign-in `optional` (OpenCode runs free models with zero credentials) never shows `signedOut` and never blocks; its status is still read and shown in Settings. Signed-out harnesses are left out where the host picks agents that can run.

All types are in `src/protocol/*.ts` (hand-edited; shared by the host and the client).

| Method | Params | Result |
| --- | --- | --- |
| `host.hello` | `{ clientKind: ClientKind, clientId: string, deviceName: string, protocolVersion: 2, appends?: boolean, lazyImages?: boolean }` | `Welcome`. With `appends`, growing messages arrive as `append` events. With `lazyImages`, pictures in tool results arrive with empty `data`; ask for each with `threads.toolImage`. The paired device keeps `clientKind` and `clientId`, the id the client gives every host it pairs with. A missing or different version is rejected with `Update m4code`; clients also reject a `Welcome` whose `host.protocolVersion` differs |
| `host.visibility` | `{ visible: boolean, active?: boolean }` | `null`. `visible` holds web push back while any client is in use; the desktop shell sends it only while also `active`, so walking away from a focused window still reaches the phone. `active` is the desktop shell's report that its user is at the computer running this host (OS idle under five minutes, screen unlocked); a client that omits it leaves its connection's active state untouched |
| `replicas.list` | `{ known: { [hostId]: { [threadId]: [version, checkpointVersion] } } }` | `{ heads, rows: Replica[], changes: CloseChange[] }`. Heads have the same shape as known. Zero means no checkpoint. A null summary records a deletion. |
| `replicas.snapshot` | `{ id, version }` | `ConversationCheckpoint` for a settled local thread at this content revision. |
| `replicas.block` | `{ hash }` | UTF-8 string for a SHA-256 digest. Join blocks in order and decode the JSON array of `[Entry, timestamp or null, EntryOrigin or null]` tuples. |
| `replicas.missing` | `{ blocks: string[] }` | Missing digests to upload. |
| `replicas.upload` | `{ hash, data }` | `null`. Stage a verified block of at most 256 KiB. |
| `replicas.apply` | `{ rows?: Replica[], changes?: CloseChange[] }` | `{ stale: string[], unlinked: string[], moved: string[] }`. The first row to name one of this host's sessions as its `continuedFrom` deletes that session, unless it is busy, has a queue or changed after the continued version; `moved` lists the sources named in the batch that are gone. What a host pulls from a Controlled only computer by itself never does this: only the client that moved the session, or a full computer, can. A change to another desktop's session goes out to this host's clients as a `closeChange` event. Commit manifests and triage decisions atomically. Stale operation IDs and unlinked host IDs are skipped. A missing block aborts the transaction. |
| `replicas.continue` | `{ hostId, id, version, projectId, confirmed? }` (`projectId` null for a session with no project) | `{ warning: string }` to confirm a checkout mismatch, or `{ thread: ThreadSummary }`. A retry for the same source checkpoint and project returns the same local continuation. |
| `threads.warm` | `{ id }` | `null`. Starts a closed session's agent because a message is being written to it; it stops again if none is sent |
| `threads.get` | `{ id }` | `ThreadDetail`; also subscribes this socket to the thread's `entry`/`truncate`/`state` events |
| `threads.unsubscribe` | `{ id }` | `null` |
| `threads.create` | `CreateThread` | `ThreadSummary`. `worktreeName` starts it in an existing worktree of the project, or makes a new one from `worktreeBase`. A null `cwd` starts a session with no project, in `chats/<id>` under the data folder. Refused `unauthorized` with the harness's sign-in hint when it carries a first message and the harness is known signed out |
| `threads.rename` | `{ id, title }` | `null` |
| `threads.regenerateTitle` | `{ id }` | `string` (the generated title) |
| `threads.delete` | `{ id }` | `null` |
| `threads.setOption` | `{ id, category, value }` (category from `ConfigOption.category`: `model`, `thought_level`, …) | `null` |
| `threads.setPermission` | `{ id, permission: Permission }` | `null` |
| `threads.setHarness` | `{ id, harness, model?, effort? }` hands the conversation to another harness | `null`; refused `unauthorized` with the target's sign-in hint when it is known signed out |
| `threads.resumeAtReset` | `{ id, on: boolean }` for a `limited` session: carry on by itself when the spent usage window resets. Refused while no reset time is known | `null` |
| `threads.triage` | `{ id, action: "pin"\|"unpin"\|"close"\|"reopen"\|"snooze"\|"unsnooze"\|"read"\|"unread"\|"move", until?: number, position?: number }`; `move` sets where the session sorts in the list, on the ms scale of `createdAt`. `close` also stops the session's agent and every subagent under it; what is queued waits until the user sends again | `null` |
| `threads.interrupt` | `{ id }` stops the running turn | `null` |
| `threads.compact` | `{ id }` | `null` |
| `threads.attachGithub` | `{ id, repo?, pull: boolean, number: number, title?, state? }` attaches a GitHub issue or pull request to the session | `null` |
| `threads.detachGithub` | `{ id, repo?, pull: boolean, number: number }` removes an attached GitHub issue or pull request | `null` |
| `threads.linkSession` | `{ id, targetId }` symmetrically links two sessions so both list each other in the right sidebar | `null` |
| `threads.unlinkSession` | `{ id, targetId }` removes the link between two sessions | `null` |
| `threads.rewind` | `{ id, ordinal, files: boolean }` cuts the conversation back to before turn `ordinal`, and restores files when `files`, once a turn still running has stopped (`conflict` when it does not within 10 s). Restoring files fails, changing nothing, when the session now works in a different folder from the one the checkpoint was taken in | `null` |
| `threads.entryAttachments` | `{ id, entryIndex }` | `string[]`: the ids of the files that user message went out with |
| `threads.toolImage` | `{ id, toolId, part }`, where `part` is the picture's place in the tool call's `content` | `string`: the picture's base64 |
| `threads.fork` | `{ id, entryIndex }` | `ThreadSummary` |
| `threads.setProject` | `{ id, projectId }` | `null`: moves a top-level, idle session into the project's folder, out of any worktree. Its agent starts over there, given the conversation so far |
| `threads.continueFresh` | `{ id }` | `ThreadSummary`. Summarizes the session into a linked fresh session |
| `message.send` | `SendMessage` (with optional `handoff` to move to another harness on send; while a turn runs, or while others wait for another harness, it queues, and the session moves when its turn comes, and optional `origin`, of which only `retry` is kept). One socket's messages to a session are taken in the order they were sent | `{ queued: boolean }`; refused `unauthorized` with the sign-in hint when the harness the message would run on is known signed out — before it is queued or steered, and never into the history |
| `queue.remove` | `{ threadId, id }` | `null` |
| `queue.sendNow` | `{ threadId, id }` | `null`. Promote the queued message if it is still waiting. |
| `approval.respond` | `{ threadId, requestId, optionId: string \| null }` (null rejects) | `null` |
| `question.respond` | `{ threadId, requestId, answers: Record<string, string \| string[] \| boolean> \| null }` | `null` |
| `projects.add` | `{ path }` | `Project` |
| `projects.remove` | `{ id }` | `null` |
| `projects.update` | `{ id, name?, trusted? }` | `null` |
| `fs.browse` | `{ path?: string }` (under `$HOME`) | `{ path, parent: string \| null, entries: DirEntry[] }` |
| `files.list` | `{ root, path? }` | `DirEntry[]` |
| `files.read` | `{ path }` | `{ text: string \| null, binary: boolean, size: number }` |
| `files.write` | `{ path, text, expected?, absent? }`; refused with `conflict` when the file no longer holds the `expected` text, or when `absent: true` and something is already there | `null` |
| `files.create` | `{ path, dir?: boolean }` | `null`: an empty file, or a folder; `Conflict` when the name is taken |
| `files.rename` | `{ from, to }` | `null`: moves a file or folder (also how a cut is pasted); `Conflict` when `to` exists, unless it is `from` with its case changed |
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
| `git.diff` | `{ cwd, path?, staged?: boolean, review?: boolean }` | `FileDiff[]` |
| `git.checkpointFiles` | `{ threadId, ordinal }` | `string[]`: every file that differs from that checkpoint now, which a rewind restoring files would change |
| `git.checkpointDiff` | `{ threadId, ordinal }` (changes made during turn `ordinal`) | `FileDiff[]` |
| `git.generateMessage` | `{ cwd, paths?: string[] }` | `string` |
| `git.commit` | `{ cwd, message, push: boolean, paths?: string[], reviewed?: FileDiff[] }` (only those files and what a rename among them came from, else everything that changed) | `string` (summary) |
| `git.putFile` | `{ cwd, path, expected: string \| null, text: string \| null }`; `null` is no file. Refused with `conflict` when the file is not as `expected` | `null` |
| `git.pull` | `{ cwd }` | `string` (summary); fast-forward only |
| `git.push` | `{ cwd }` | `string` |
| `git.createPr` | `{ cwd, title, body, draft?, threadId? }` | `string` (URL) |
| `git.branches` | `{ cwd }` | `{ current: string \| null, local: string[] }` |
| `git.switch` | `{ cwd, branch, create: boolean }` | `string` |
| `worktrees.list` | `{ cwd }` | `WorktreeList`: the repository's working trees, the main checkout first, with the sessions in each |
| `worktrees.switch` | `{ threadId, worktree: string, base: WorktreeBase, force: boolean }` | `WorktreeSwitch`. `worktree` is a listed folder, `main`, a worktree's name, a new name, or `""` for a new one with a made-up name. The session restarts there and resumes its conversation. Without `force`, uncommitted files in the old folder answer `uncommitted` and nothing moves |
| `worktrees.inspect` | `{ folder, mainCheckout?: string }` | `WorktreeLeftovers`: what removing it throws away, and a running session still in it |
| `worktrees.remove` | `{ folder, mainCheckout?: string, discard: boolean }` | `string`. Refused while a running session is in it; sessions that were there move to the main checkout |
| `worktrees.stored` | `{}` | `StoredWorktree[]`: the worktree folders in m4code's data folder |
| `worktrees.deleteUnlisted` | `{ folder }` | `string`: deletes a folder in m4code's worktree store that git no longer lists |
| `terminal.open` | `{ cwd, cols, rows, clientTerminalId? }` | `{ id, seq, cols, rows }`; output arrives as `terminal` events (`data` is UTF-8 text, `seq` counts its chunks from 1), delivered only to the socket attached to the terminal. A `clientTerminalId` that already names a live terminal of the same owner (the device, or the proxied origin where `terminal-reattach-v1` applies) returns that terminal instead of spawning another |
| `terminal.attach` | `{ id, afterSeq? }` | `{ id, seq, cols, rows, exited, code?, truncated, fromSeq }`. Attaches the caller (any socket of the same owner; another owner's is `not_found`, as for an unknown id), taking the terminal over from the socket attached before. Chunks with a `seq` above `afterSeq` (default 0) still in the host's 1 MiB scrollback are resent as `terminal` events with `replay: true` before live output resumes; `truncated` says some of what was asked for is gone, and `fromSeq` is where the replay starts. An exited terminal stays attachable for a while and answers with its `code` |
| `terminal.detach` | `{ id }` | `null`. Detaches the caller without ending the terminal, which runs on detached (its output churns the scrollback) until reattached, closed, or its idle time runs out; a no-op when the caller was not attached |
| `terminal.list` | `{}` | `TerminalInfo[]` for the caller's owner: `{ id, cwd, cols, rows, attached, exited, code?, createdAt, lastActivityAt, seq }` |
| `terminal.input` | `{ id, data }` | `null`. The owner only: refused `not_found` for another owner's or an exited terminal |
| `terminal.resize` | `{ id, cols, rows }` | `null` |
| `terminal.close` | `{ id }` | `null`. Ends the terminal at once, with no `terminalExit` event; closing again is no error |
| `lsp.start` | `{ root, language }` | `{ id, languages }`: the language server for a Monaco `language` in `root` (TypeScript and JavaScript: the bundled `typescript-language-server`, run with Node; Rust: `rust-analyzer`; Go: `gopls`; Python: `pyright-langserver`; C and C++: `clangd`, each from PATH), with every language it serves. `unsupported` for a language with no server, `not_found` when its program is missing. What it writes arrives as `lsp` events (`message` is one JSON-RPC message), delivered only to the socket that started it; `lspExit` says it ended. It stops with that socket |
| `lsp.send` | `{ id, messages }` | `null`; writes JSON-RPC messages to the server in order. Calls on a socket run concurrently, so a client sends its next batch only after the last one answered. The host fills in `initialize`'s `rootUri` and `workspaceFolders` with `root` |
| `lsp.stop` | `{ id }` | `null` |
| `usage.windows` | `{}` | `UsageWindow[]`. An `id` ends in `five_hour`, `seven_day` or `subscription_month`, after its model group's name when an agent has several. An `id` with a `/` (OpenCode Go's `opencode-go/five_hour`) counts only for the models whose id starts with what is before it, and a client warns about no other. A month's `windowDurationMins` is its own, or `null` when its reset does not say |
| `intelligence.nudge` | `{ id }` for a session, or `{ harness }` for a new one | `null`, or `{ kind, text, harness, model }`: one suggestion to use another agent. `kind` is `limit`, `cache`, `pace` or `unused` |
| `settings.get` | `{}` | the environment settings object |
| `settings.set` | `{ path: string, value }` or `{ updates: { path: string, value }[] }` (dot paths into the settings object, applied atomically) | `null` |
| `harness.checkUpdate` | `{ harness: Harness }` | Installed and latest versions and the global installer command, or null if missing. Custom paths have no installer. `selfUpdates` marks a CLI (Antigravity) that updates itself in the background, so it never gets a command. |
| `harness.config` | `{ harness: Harness }` | `HarnessConfig`: `enabled`, `problem`, `checking`, `modelsError`, `models`, `picked` (`null` = every model on), `delegation` (`on`, `crossHarness`, the adapter's `refusal`), Claude Code's own `claude` settings (Chrome, hidden skills, the pinned `executable` and the one discovery `found`, costly settings), every declared `features` row (available or not, with the refusal) and the provider's `warning`. `problem` means it cannot run; `checking` marks a model lookup running now, and `modelsError` gives why the last one failed while the last known `models` stay listed and usable |
| `harness.set` | `{ harness, path: string, value }`, one of the paths that page writes: `enabled_harnesses`, `claude_path`, `chrome_default`, `limits` (the hidden-skills text), `claude_models`, `claude_picked`, `claude_subagents[.on\|.cross_harness\|.edits]`, `custom_subagents[.codex\|.opencode\|.antigravity\|.vibe]`, `custom_subagents.<agent>_cross_harness\|_edits\|_models\|_catalog`, `usage_group` (a usage model-group key, or null for all groups) | `null`; refuses the last enabled harness, a path another harness owns, an executable that is neither a file nor on the PATH, and a bad skill name |
| `harness.models` | `{ harness, query? }` (`query` filters on every word of the name or id) | `HarnessModelRow[]`: what the adapter offers, then any ticked id it no longer offers, marked `offered: false`. A failed refresh keeps the last known rows |
| `harness.setModels` | `{ harness, picked: string[] }` (empty means every model on, as the page stores an untouched harness) | `null` |
| `harness.install` | `{ harness: Harness, cols?, rows? }` | `HarnessActionTerminal`: starts a PTY running the harness's global installer and refreshes PATH/harnesses on exit. Refuses an existing Antigravity CLI (`Unsupported`): agy self-updates, so its installer would only print a notice |
| `harness.signIn` | `{ harness: Harness, switchAccount?: boolean, cols?, rows? }` | `HarnessActionTerminal`: optionally signs out first when `switchAccount` is true, then starts a PTY running the CLI's interactive sign-in; on exit the cached sign-in reading is dropped and read again, so `signedOut` clears |
| `harness.signOut` | `{ harness: Harness }` | `null`: clears the CLI's saved credentials, drops the cached sign-in reading and refreshes harnesses |
| `harness.doctor` | `{}` | `HarnessInfo[]` as they stand; also asks every enabled harness's adapter for its models and permission modes in the background (a `harnesses` event carries the answers; a failed lookup sets `modelsError` and keeps the last known `models`, retrying with growing pauses). The host does the same at start and when `enabled_harnesses` or `claude_path` changes; the first page view asks again at most once a minute. Every cached sign-in reading is dropped and read again first |
| `devices.list` | `{}` | `Device[]` |
| `devices.pair` | `{ access?: "full" \| "controlled" }` (default `"full"`) | `Pairing`. A `controlled` code can only be redeemed by a computer with a usable `peer` backlink, gives `token: ""` and creates no device |
| `devices.revoke` | `{ id }` | `null`; revoking a client on one computer also signs the same `clientId` out of every member. A client revoking its own device removes only that pairing on that host |
| `push.subscribe` | `{ endpoint, p256dh, auth, vapidPrivate, vapidPublic }`: a paired browser's push subscription and the P-256 VAPID key it made for itself, base64url. The host sends Web Push while no client reports a visible window or an active user, and then keeps the notice off its desktop. It skips `info` and subagent completions | `null` |
| `push.unsubscribe` | `{ endpoint }` | `null` |
| `peers.list` | `{}` | `PeerSummary[]`: directly linked peers, peers discovered transitively through them, and members of the network that nothing links to (`linked` and `reachable` false, `address` empty), each with its `access`, its clients and its 100 most recent top-level sessions as of the last sync, so any paired client sees the sessions of every desktop in the mesh |
| `peers.link` | `{ address, code, access?: "full" \| "controlled" }` (default `"full"`) | `PeerSummary`; links to another host over LAN/Tailscale and joins the whole network. `access` is what the linked computer gets. Refused on a controlled computer with `This computer is Controlled only. Add devices from one with Full access.` |
| `peers.unlink` | `{ hostId }` | `null`; removes that host from the whole network and revokes its tokens on every member; naming this host's own id makes it leave. Refused on a controlled computer unless naming itself |
| `peers.setAccess` | `{ hostId, access: "full" \| "controlled" }` | `null` (orchestrate scope); changes a member's access and pushes it to every member. Lowering to `controlled` voids its tokens on every member; raising needs a full computer; a host may only lower its own access; refused on a controlled computer |
| `peers.sync` | `{}` | `PeerSummary[]`; triggers an immediate bi-directional settings, skills and network sync with every linked peer |
| `peers.invite` | `{ hostId }` | `PeerInvite`; asks a linked (or transitively discovered) peer for a fresh one-time pairing code |
| `update.status` | `{}` | `UpdateState`; this host's current app and coding-agent update state |
| `update.report` | `{ state: UpdateState, replyTo?: string, replyError?: string \| null }` | `null`; local desktop shell only (bootstrap token, `device === null`). Reports shell app update state (preserving host-owned harness update states) and acknowledges host-issued `updateCommand` events |
| `update.check` | `{ hostId?: string, harness?: Harness, target?: "app" \| "harnesses" \| "all" }` | `UpdateState`; checks for signed app updates (default `"app"`) — from the desktop shell, or from the host itself on a packaged Linux server under systemd — one coding agent (`harness`), all coding agents (`"harnesses"`), or both (`"all"`) on this host or a linked peer via `/peer-update/v2` (rejects specifying both `harness` and `target`) |
| `update.install` | `{ hostId?: string, harness?: Harness, target?: "app" \| "harnesses" \| "all" }` | `UpdateState`; installs a ready app or coding-agent update (rejects fresh first-time CLI installs and specifying both `harness` and `target`). App installs run immediately when idle or `auto_resume_on_startup` is on and otherwise defer until idle; a headless Linux server refuses an app install while busy instead of deferring. Coding-agent installs run headlessly in the background when that harness has no active sessions and otherwise defer until that harness is idle. With `target: "all"`, ready coding-agent installs run first and any ready app restart waits until those coding-agent operations settle or are cancelled |
| `update.cancel` | `{ hostId?: string, harness?: Harness, target?: "app" \| "harnesses" \| "all" }` | `UpdateState`; cancels a deferred (`waitingForIdle`) app update (default `"app"`), one coding agent (`harness`), all deferred coding agents (`"harnesses"`), or both (`"all"`, also clearing any app restart held for active coding-agent installs) |
| `update.checkAll` | `{ harness?: Harness, target?: "app" \| "harnesses" \| "all" }` | `Record<string, UpdateActionResult>`; checks this host and reachable linked peers in parallel (default `"app"`, or `"harnesses"` / `"all"` / `harness` including headless hosts for coding agents) |
| `update.installAll` | `{ harness?: Harness, target?: "app" \| "harnesses" \| "all" }` | `Record<string, UpdateActionResult>`; installs ready updates on reachable linked peers first, then triggers local updates last (with local coding agents coordinated ahead of local app restart) |
| `platform.editors` | `{}` | `EditorChoice[]`: VS Code and Zed with `available`, and which one a click opens |
| `platform.checks` | `{}` | `SystemChecks`: availability of Git, Node.js, GitHub CLI, Tailscale and editors for first-time setup |
| `platform.enableTailscaleHttps` | `{}` | `TailscaleCheck`: enables `tailscale serve` HTTPS for remote access (updated address in `httpsUrl`) |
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
| `github.detail` | `{ cwd, repo?, number, after? }` (`after` is the `next` cursor of a previous page, for conversations past the first 100 timeline items; later pages carry no `files`) | `GithubDetail`: the `item`, its `body`, `reactions`, `timeline: GithubEntry[]`, `next` (the cursor for the following page, when there is one), and for a pull request `pr` (branches, `+`/`−`, checks, reviewers, merge state) and `files` (patches split into lines) |
| `github.choices` | `{ cwd, repo? }` | `GithubChoices`: the repository's `labels`, `people` (who can be assigned or asked for a review) and open `milestones` |
| `github.change` | `{ cwd, repo?, number, change: GithubChange }` (one thing done to an issue or pull request: comment, close, reopen, label, review, merge, delete or restore its branch, ...). `Merge`, `Review`, `LineComment` and `UpdateBranch` carry the `head` commit the user was looking at, so GitHub refuses them once the branch moved on | `null` |
| `github.createIssue` | `{ cwd, repo?, title, body }` | `number`: the issue it opened |
| `github.checkout` | `{ cwd, number }` (`gh pr checkout` in the folder) | `string`: the branch it left checked out |

`terminal-reattach-v1` (protocol version still 2) makes interactive terminals durable: a socket going away detaches its terminals instead of ending them, and they keep running — background work included — until their owner reattaches (`terminal.attach`), closes them, or idle detached time (30 minutes) ends them. At most 16 detached terminals per owner and 32 live terminals per host. A `terminalExit` for an exit that happened while detached carries `detached: true` when it is delivered on reattach. Harness install and sign-in terminals stay socket-bound and end with their socket.

`Welcome.access` and `peers` events carry this host's own `NetworkAccess` (`full` or `controlled`). A `memberJoined` event carries the `NetworkMember` that joined, for entries that joined within the last hour and never for this host itself. `PeerSummary.access` is that peer's access. `HostDescriptor.capabilities` includes `"headless"` on a host with no window. Clients show such a host as a server: `PeerSummary.machine` says `"server"`, while `HostDescriptor.machine` and the `machine` and `fromMachine` fields of `SyncPayload` only ever say `"desktop"` or `"laptop"`, because hosts up to beta.13 refuse any other word; `server` and `fromServer` beside them carry it.

A message the host sends on its own says so in its `EntryOrigin`. `check` is the result of a tool call (`run_check`, `send_session_message` and the other long ones) that went on after it answered, for an agent that could not wait for it. `startupResume` is the message m4code sends to carry on a session that was working when it last stopped.

Opening a folder needs the `orchestrate` scope unless the host already works in it: `threads.create` and
`projects.add` take a folder that must exist and must not be a filesystem root, the home folder itself or a system
folder, and a folder outside home becomes a trusted project.

HTTP besides `/ws`:

- `POST /desktop-update` lets the local installed desktop ask a standalone host to exit for a verified update. Requires loopback and the bootstrap bearer token. Browser origins, cookies and paired tokens are refused. Busy hosts return 409. The installer waits for the data-folder lock before replacing the app.

- `GET /.well-known/m4code/host` → `HostDescriptor` (no auth). `capabilities` includes `"headless"` on a host with no
  window.
- `POST /pair` with `{ "code": "<six digits>", "name": "<device name>", "host"?: { "environmentId", "hostName", "gives"?, "linked"?, "stamp"? }, "peer"?: PeerBacklink, "replaces"?: "<old token>" }` → `{ "token", "hostName", "environmentId", "address", "access", "stamp"? }`. Unauthenticated
  by design: the code is the credential. `host` says the caller is a computer, which access it gives this host in
  return (`gives`) and whether it is linked to others already (`linked`; a controlled code then answers 403). When both
  computers pair with each other at once, one of the two requests gets 409 and the other goes on. `access` is what the code gives the caller.
  A code opened as `controlled` gives `token: ""`, creates no device, and needs a usable computer `peer` backlink; a phone,
  a browser or a computer without one gets 403: `This code is for a computer that is Controlled only. Open a Full access
  code for a phone or browser.` If `peer` is included, this host automatically links back to it; a full code still pairs
  when that backlink probe fails. The device that `replaces` (or the `m4code_token` cookie) names is revoked, so a client
  pairing again is listed once. Several codes can be open at once; a wrong guess spends an attempt from each. A linked
  computer's token rows record its `host_id`; a host whose network entry was removed is refused unless it opened a manual
  code, which lets a new code let it back in.
- `POST /session-sync/v2` requires a linked peer's orchestrate token and `protocolVersion: 2`. The request names a read method (`list`, `snapshot` or `block`) and its parameters. The unversioned `/session-sync` route rejects missing or different versions before reading any records. The list returns the server's own rows and only close changes addressed to the authenticated caller, and `block` serves only blocks referenced by the server's own checkpoints. The WebSocket `replicas.*` methods require the `orchestrate` scope and are advertised by the `session-replication-v2` capability. A trusted paired client can forward records for directly linked desktops. Only a session's owner applies its close decision. Activity, rewinds and local triage advance the guard. For a common guard, the larger `(order, op)` wins. Clients retain a pending change until a decision or a newer guard supersedes it.
- `POST /sync/v2` (orchestrate bearer auth) with `SyncPayload` containing `protocolVersion: 2` → `SyncPayload`. Bi-directional LWW merge of shared settings, managed skills, and peer discovery. `SyncPayload` gains optional `network: NetworkMember[]`; an older host omits it and it counts as `[]`. The network list is merged before anything else in the payload. From a controlled peer only its own host name, address, machine, update, threads and devices are accepted; its settings, skills, observations, network, peers and session changes are ignored. Sync to a controlled peer sends only settings, skills and network. A sync whose caller is a controlled host by `hostOfDevice` gets 403. Full members link to each other automatically when they discover each other through sync. The unversioned `/sync` route rejects missing or different versions before deserializing the payload, and v2 clients call only `/sync/v2`, which older hosts do not have.
  Each host advertises only the peers it links to itself, and a host a sender stops naming is dropped.
- `POST /peer-code` (orchestrate bearer auth) → `PeerInvite`. Issues a fresh pairing code for this host to an already-linked peer.
- `POST /peer-invite` (orchestrate bearer auth) with `{ "hostId", "hops" }` → `PeerInvite`. Transitive peer invite relay (up to 3 hops).
- `POST /peer-unlink` (orchestrate bearer auth) with `{ "environmentId" }` → `{ "ok": true }`. Revokes the caller's token, and removes the peer link when that token is the one the link gave the caller. Kept working for older hosts; new removals travel through the network list. With `"network": true` it only drops the link to the caller.
- **Removal and leaving.** Every host that drops a removed computer keeps its address and token, and sends it `/sync/v2` with its own removed entry and then `/peer-unlink` until it answers, also after a restart. A host that left answers the peer routes with 410 to a token it had given another computer, until it joins a network again; the caller then removes it from the list. Any other void token gets 401. The token is checked again once the body is read, and before a code from `/peer-code` or `/peer-invite` is handed over.
- **Member stamps.** `updatedAt` and `revokedAt` travel unchanged and are only compared with each other. An entry stamped more than a day ahead is not taken yet. What a `revokedAt` voids is fixed on the receiver's own clock when it first hears of it. A computer's own word that it is in, or full, is not taken. `/pair` passes the `stamp` of the caller's entry, or of its removal, so a removal that is still travelling cannot undo the new pairing.
- `POST /peer-bridge` (orchestrate bearer auth) with `{ "tool", "args", "origin"?, "fromHarness"?, "fromHost"?, "deadline"? }` → `{ "ok": boolean, "text": string }`. Runs a cross-session MCP bridge action on a linked peer host (listing, searching, reading, starting, messaging, model switching, closing, or transferring a session across devices). The receiving host does not ask anyone: a sender whose session is Read Only asks its own user before it forwards a call that starts, writes to or runs a session.
- `POST /peer-update` (orchestrate bearer auth) with `{ "action": "check" | "install" | "cancel" }` → `{ "ok": true, "state": UpdateState }` or `{ "ok": false, "error": string }`. Runs a centralized desktop app update action on a linked peer (legacy v1 route).
- `POST /peer-update/v2` (orchestrate bearer auth) with `{ "action": "check" | "install" | "cancel", "harness"?: Harness, "target"?: "app" | "harnesses" | "all" }` → `{ "ok": true, "state": UpdateState }` or `{ "ok": false, "error": string }`. Runs a scoped app or coding-agent update action on a linked peer supporting `harness-updates-v1`; older peers answer 404 rather than misrouting a harness command to the app updater.
- `POST /attachments` with the file as the raw body, headers `Content-Type` and `X-File-Name` → `Attachment` JSON. Auth as above.
- `GET /attachments/<id>` → the bytes, with the file name form-encoded in `X-File-Name`.
- `GET /files/image?path=<path>` → an image file under a guarded host path, with `Content-Type` and `Content-Security-Policy: sandbox`.

**Subagent lines.** A session's conversation gets a `Notice` entry with the child's `threadId` for every start and every
new message of a subagent, m4code's and an agent's own alike: `Spawned subagent <title> (<agent>).`,
`Resumed subagent <title> (<agent>).` for one that had finished, and `Messaged subagent <title> (<agent>).` for one still
working. Clients draw each as a card. A client that does not know a wording shows the line as it is.
