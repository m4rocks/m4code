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
| `host.hello` | `{ clientKind: ClientKind, deviceName: string }` | `Welcome` |
| `threads.get` | `{ id }` | `ThreadDetail`; also subscribes this socket to the thread's `entry`/`truncate`/`state` events |
| `threads.unsubscribe` | `{ id }` | `null` |
| `threads.create` | `CreateThread` | `ThreadSummary` |
| `threads.rename` | `{ id, title }` | `null` |
| `threads.delete` | `{ id }` | `null` |
| `threads.setOption` | `{ id, category, value }` (category from `ConfigOption.category`: `model`, `thought_level`, …) | `null` |
| `threads.setPermission` | `{ id, permission: Permission }` | `null` |
| `threads.setHarness` | `{ id, harness, model? }` hands the conversation to another harness | `null` |
| `threads.setLimitPolicy` | `{ id, policy: LimitPolicy }` | `null` |
| `threads.triage` | `{ id, action: "settle"\|"unsettle"\|"pin"\|"unpin"\|"archive"\|"unarchive"\|"snooze"\|"unsnooze"\|"read"\|"unread", until?: number }` | `null` |
| `threads.interrupt` | `{ id }` stops the running turn | `null` |
| `threads.stop` | `{ id }` ends the agent process | `null` |
| `threads.compact` | `{ id }` | `null` |
| `threads.rewind` | `{ id, ordinal, files: boolean }` cuts the conversation back to before turn `ordinal`, and restores files when `files` | `null` |
| `threads.fork` | `{ id, entryIndex }` | `ThreadSummary` |
| `threads.review` | `{ id }` starts a reviewer agent on the thread's diff | `ThreadSummary` (the reviewer, a child) |
| `message.send` | `SendMessage` | `{ queued: boolean }` |
| `queue.remove` | `{ threadId, id }` | `null` |
| `queue.edit` | `{ threadId, id, text }` | `null` |
| `approval.respond` | `{ threadId, requestId, optionId: string \| null }` (null rejects) | `null` |
| `question.respond` | `{ threadId, requestId, answers: Record<string, string \| string[] \| boolean> \| null }` | `null` |
| `projects.add` | `{ path }` | `Project` |
| `projects.remove` | `{ id }` | `null` |
| `projects.update` | `{ id, name?, trusted? }` | `null` |
| `fs.browse` | `{ path?: string }` (under `$HOME`) | `{ path, parent: string \| null, entries: DirEntry[] }` |
| `files.list` | `{ root, path? }` | `DirEntry[]` |
| `files.read` | `{ path }` | `{ text: string \| null, binary: boolean, size: number }` |
| `files.write` | `{ path, text }` | `null` |
| `files.search` | `{ root, query, limit? }` | `string[]` (paths relative to root) |
| `git.status` | `{ cwd }` | `GitStatus` |
| `git.diff` | `{ cwd, path?, staged?: boolean }` | `FileDiff[]` |
| `git.checkpointDiff` | `{ threadId, ordinal }` (changes made during turn `ordinal`) | `FileDiff[]` |
| `git.generateMessage` | `{ cwd }` | `string` |
| `git.commit` | `{ cwd, message, push: boolean }` | `string` (summary) |
| `git.push` | `{ cwd }` | `string` |
| `git.createPr` | `{ cwd, title, body, threadId? }` | `string` (URL) |
| `git.branches` | `{ cwd }` | `{ current: string \| null, local: string[] }` |
| `git.switch` | `{ cwd, branch, create: boolean }` | `string` |
| `terminal.open` | `{ cwd, cols, rows }` | `{ id }`; output arrives as `terminal` events (`data` is UTF-8 text), delivered only to the socket that opened the terminal |
| `terminal.input` | `{ id, data }` | `null` |
| `terminal.resize` | `{ id, cols, rows }` | `null` |
| `terminal.close` | `{ id }` | `null` |
| `usage.windows` | `{}` | `UsageWindow[]` |
| `usage.spend` | `{ days }` | `SpendDay[]` |
| `settings.get` | `{}` | the environment settings object |
| `settings.set` | `{ path: string, value }` (dot path into the settings object) | `null` |
| `devices.list` | `{}` | `Device[]` |
| `devices.pair` | `{}` | `Pairing` |
| `devices.revoke` | `{ id }` | `null` |
| `scheduled.list` | `{}` | `Scheduled[]` |
| `scheduled.save` | `Scheduled` | `null` |
| `scheduled.delete` | `{ id }` | `null` |
| `skills.list` | `{}` | `SkillInfo[]` |
| `skills.toggle` | `{ name, enabled }` | `null` |
| `github.list` | `{ cwd, kind: "issues" \| "pulls", state?: "open" \| "closed" }` | `{ number, title, state, author, url, updatedAt }[]` |
| `importer.preview` | `{}` | `{ projects: number, threads: number, path: string \| null }` |
| `importer.run` | `{}` | `{ projects: number, threads: number }` |

Opening a folder needs the `orchestrate` scope unless the host already works in it: `threads.create` and
`projects.add` take a folder that must exist and must not be a filesystem root, the home folder itself or a system
folder, and a folder outside home becomes a trusted project.

HTTP besides `/ws`:

- `GET /.well-known/m4code/host` → `HostDescriptor` (no auth).
- `POST /pair` with `{ "code": "<six digits>", "name": "<device name>" }` → `{ "token": "<token>" }`. Unauthenticated
  by design: the code is the credential. It also sets the `m4code_token` cookie a browser keeps. Pairing is opened by
  `devices.pair` and is good for one redemption.
- `POST /attachments` with the file as the raw body, headers `Content-Type` and `X-File-Name` → `Attachment` JSON. Auth as above.
- `GET /attachments/<id>` → the bytes.
- `GET /*` → the embedded web build (`dist/`), `index.html` for unknown paths.
