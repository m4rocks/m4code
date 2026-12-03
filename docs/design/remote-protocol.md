# Remote protocol

Status: proposed. This is step 2 of [remote.md](remote.md). It lists the messages between a client and a host, and what each one replaces in today's code.

## Transport

The protocol is JSON-RPC 2.0, the framing ACP already uses. Over the network each message is one WebSocket text frame. Inside a desktop app the window and its host exchange the same typed Rust values over a channel and skip JSON.

The message types live in a new crate, `protocol/`, that has no GPUI and no I/O. The app and the wasm client both depend on it. Each message is a serde enum variant, so the in-process transport and the WebSocket transport carry the same values.

A client sends requests and gets responses. A host sends notifications. A host never sends a request to a client. Questions from an agent reach the client as notifications and come back as client requests, so a host never waits on one client.

## Connecting

The client opens `wss://<machine>.<tailnet>.ts.net:8734/m4code`. `tailscale serve` forwards it to the host on `127.0.0.1:8734` and adds `Tailscale-User-Login`. The host closes the socket unless the login is its own user's, the `Origin` is absent or allowed (the host's own origin, the public address, or a paired peer's origin), and the client is authenticated. Same-origin web clients authenticate via the `HttpOnly` device cookie on the WebSocket upgrade; cross-origin web clients and remote desktops send their issued token in `host/hello` (never in the URL query). The host closes the socket if `host/hello` does not arrive within 5 seconds or if any other method arrives first.

The first request is `host/hello`.

```json
{ "method": "host/hello", "params": { "protocol": 1, "client": "web", "capabilities": ["highlight"], "token": "..." } }
```

The response names the host and what it supports:

```json
{
  "host": "4f0c...",
  "machine": "desktop",
  "version": "0.12.1",
  "protocol": 1,
  "path_style": "posix",
  "capabilities": ["chat", "git", "files", "terminal", "lsp", "github", "highlight"]
}
```

`host` is a UUID the host creates once and stores in its data folder. Clients key everything by `SessionKey { host, id }`, not by address. `path_style` is `posix` or `windows`, so clients format host paths without assuming their own OS rules. `protocol` is the highest version both sides speak. A host whose `protocol` is below the client's minimum gets an "update this machine" screen. The client hides every feature whose capability the host lacks.

A client capability tells the host what the client can't do itself. `highlight` from a client asks the host to attach highlighted spans to file text and diffs. The wasm client sends it because `gpui-component` has no tree-sitter on wasm.

## Subscriptions and ordering

Live state reaches a client through subscriptions. Each `*/subscribe` request returns a snapshot with a sequence number `seq`. Each later notification names what it belongs to, such as its `session`, and carries the next `seq` for it. A client ignores a notification it already has. A client that sees a gap drops its copy and subscribes again. `*/unsubscribe` ends one subscription. Closing the socket ends them all.

Clients cache nothing between connections. When a host goes away, its projects and sessions leave the client's sidebar.

## Workspace

`workspace/subscribe` returns the host's projects and session list. Projects are today's `store::Project`, with `git.remote` normalized for merging across machines. Sessions are today's `SessionRecord` plus a live state: a phase of `starting`, `ready` or `ended`, and whether a turn is `working`.

`workspace/changed` notifies the client when a project or session is added, removed or changed. It carries the whole new record, not a patch.

Requests:

| Method | Does |
| --- | --- |
| `project/add` | Adds a folder on the host as a project |
| `project/remove` | Removes a project from the list |
| `session/new` | Starts a session in a project with a harness, model and effort |
| `session/rename` | Sets `custom_title` |
| `session/delete` | Deletes the session and its record |
| `settings/get`, `settings/set` | Reads or writes host settings, the parts of `store::settings` that belong to the machine |

Client preferences such as theme, layout and key bindings stay in the client. The browser keeps them in local storage.

## Sessions

`session/subscribe` returns a snapshot of one session:

- `thread`: the `m4code_protocol::thread::Thread` state. It has entries, plan, commands, title, modes, mode, config, context, cache usage, and the message being written, so a client can join mid-message.
- `phase` and `working`.
- `queue`: the prompts the user queued, as id and text. Prompts m4code sends on its own, such as hidden system prompts, stay on the host.
- `requests`: the open permission requests and questions.

After the snapshot, the host forwards each ACP `session/update` to the client as `session/update { session, seq, update }`, after the harness's adapter has rewritten it as it does today. The client applies it with the same `Thread::apply` the desktop uses today. The host applies it to its own copy first, so a later snapshot matches.

The host also sends `session/state { seq, phase, working, queue }` whenever one of those changes.

Requests name their session in a `session` field, as notifications do, so one socket can carry many sessions:

| Method | Does | Replaces |
| --- | --- | --- |
| `session/prompt` | Adds text and attachments to the host's queue | `Queued` push in `ThreadView` |
| `session/queue` | Edits, removes or reorders queued prompts | `thread::queue` edits |
| `session/cancel` | Ends the current turn | ACP `session/cancel` |
| `session/steer` | Sends text into the running turn | `_session/steering`, `_m4code/steer` |
| `session/set_mode` | Sets the permission mode | ACP mode change |
| `session/set_model` | Sets model and effort | ACP `session/set_model` |
| `session/set_config` | Sets one config option | ACP `session/set_config_option` |
| `session/answer` | Answers one request by its id | `Connection::respond` |

Every connected client can send. The host queues prompts in the order they arrive.

### Permissions and questions

The host normalizes every ACP permission request, elicitation, bridge prompt, and async ask into a `Question { id, title, options, multi_select, takes_own_answer }` and sends `session/request { session, seq, question }` to every subscriber. The host steps through multi-field elicitations itself, so clients never parse harness-specific ACP params.

The first `session/answer` for an id wins. The host passes it to the agent and sends `session/resolved { session, seq, id }` to every subscriber. A later answer for the same id gets an error. The client then shows the request as answered.

### Bounded snapshots

`session/subscribe` truncates tool output over 64 KB and marks those entries as truncated, so initial snapshots stay bounded. `session/entry { session, index }` fetches the full entry on demand.

### Attachments

`files/upload` takes bytes and a file name and returns a path in a host temp folder. `session/prompt` refers to attachments by that path.

## Git

Each request takes a `cwd` and maps to one function in `src/git/`. Those functions already take a path and return a result, so the host calls them as they are.

| Method | Calls |
| --- | --- |
| `git/info` | `git::detect` |
| `git/changes` | `git::snapshot::changes` |
| `git/changed_lines` | `git::lines::changed_lines` |
| `git/revert_hunk`, `git/restore` | `snapshot::revert`, `snapshot::restore` |
| `git/pending`, `git/commit_and_push`, `git/pull` | `git::commit` |
| `git/branches`, `git/switch_branch`, `git/create_branch`, `git/delete_branch` | `git::commit` |
| `git/worktree_add`, `git/worktree_remove`, `git/worktree_leftovers` | `git::worktree` |

## Files

| Method | Does |
| --- | --- |
| `files/read` | Returns a file's text, with highlighted spans when the client asked for `highlight` |
| `files/write` | Writes a file inside a project |
| `files/list` | Lists a folder |
| `files/search` | Finds files by name in a project |
| `files/watch`, `files/unwatch` | Starts or stops `files/changed` notifications for a folder |

Reads can reach any file the host's user can read, so links to files outside the project work. Writes stay inside a project folder.

## Terminal

The host runs the PTY and the `alacritty_terminal` emulator as `src/terminal/` does today. `alacritty_terminal` does not build for wasm, so the client never parses terminal output.

| Method | Does |
| --- | --- |
| `terminal/open` | Starts a shell in a folder and returns its id and screen |
| `terminal/input` | Sends bytes, already encoded by `terminal::keys` on the client |
| `terminal/resize` | Sets columns and rows |
| `terminal/scroll` | Moves the view into scrollback |
| `terminal/close` | Ends the shell |

The host sends `terminal/screen { id, seq, rows, cursor }` with only the rows that changed since the last one, at most once per frame. A new subscriber gets every row. `terminal/exited` reports the exit code.

## Language servers

The LSP client in `src/lsp/` already speaks JSON-RPC over stdio. Remotely, the host starts the server and the client sends and receives its messages unchanged.

| Method | Does |
| --- | --- |
| `lsp/start` | Starts a server for a language in a project and returns its id |
| `lsp/send` | Passes one LSP message to the server |
| `lsp/stop` | Ends the server |

The host sends `lsp/message { id, message }` for each message from the server. URIs in messages name paths on the host, which match the paths the client uses for that host.

## GitHub

`github::cli::Gh` sends every GitHub call through `gh api` as `graphql(query, vars)` or `rest(method, path, body)`. The protocol carries those two calls. The GitHub pane keeps building its own queries on the client.

| Method | Calls |
| --- | --- |
| `github/auth` | `Gh::auth_status` |
| `github/graphql` | `Gh::graphql` |
| `github/rest` | `Gh::rest` |
| `github/checkout` | `Gh::checkout` |

## Errors

A failed request returns a JSON-RPC error with a message the client can show. The `data` field holds a `kind`: `not_found`, `unsupported`, `already_answered`, `conflict` or `failed`.

## Compatibility

Older clients reject a conversation entry or tool status they don't know. Adding a variant to the conversation model therefore raises the protocol version. Capability lists and client kinds accept unknown values, so adding one of those does not.

Paths are sent as the host writes them. A client never splits a host path into parts with its own platform's rules.

## Open questions

- Settings: which settings belong to the machine and which to the client. A first pass puts harness paths, defaults and adapter switches on the host and everything visual on the client.
- Subagents: they are sessions with a parent. The workspace snapshot can carry them like any other session. The MCP tools that start them run on the host.
- Notifications: a session that finishes while the window is in the background notifies on the client's machine. Whether every client notifies or only the last one used is undecided.
