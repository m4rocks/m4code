# Remote control and the web client

Status: proposed. Nothing here is built yet.

## Goal

A user with m4code on two machines can see and drive the sessions of both from either one. A browser at m4code's public address shows the same m4code UI and drives the same machines. The browser runs no agent, stores no project and writes no file. Until it connects to a desktop, it can do nothing.

The model follows t3code (`pingdotgg/t3code`). Its desktop app bundles a server, its own window is one client of that server, and `app.t3.codes` is a client that connects straight to each server with no proxy.

## Terms

- **Host**: the part of a running m4code desktop app that owns sessions, harness processes, git, files, the terminal, language servers and stored state.
- **Client**: the part that draws the workspace and sends the user's actions to a host.
- **Machine**: one desktop running m4code. Every machine runs one host.

## Decisions

**One code path.** The app splits into a host core and a client. The desktop window is a client of its own in-process host and talks to it through the same protocol that remote clients use over the network. No feature works only locally.

**Every desktop hosts.** There is no headless host and no client-only desktop. Closing m4code on a machine ends that machine's sessions for every client.

**The browser is a client only.** GPUI's web backend (`gpui-pre-web`, WebGPU with a WebGL fallback) draws the same client compiled to `wasm32-unknown-unknown`. The public address serves this build. The browser keeps its list of hosts in local storage.

**Responsive UI replaces the mobile companion.** The GPUI workspace will adapt to narrow viewports so the web client works on phones as well as desktop browsers. On mobile screens the sidebar collapses into a drawer and panes switch one at a time. Once the responsive web client and host protocol reach parity, they replace the separate Preact SPA in `mobile/` and its companion server in `src/remote/`.

**Everything goes over the protocol.** Remote clients get chat, permissions and questions, review, git, editor mode, the terminal, language servers and the GitHub pane.

**Transport.** WebSocket over Tailscale on port 8734. Each host exposes `wss://<machine>.<tailnet>.ts.net:8734/m4code` through `tailscale serve` (leaving port 443 free for the user's own services), and also serves the GPUI web client at `https://<machine>.<tailnet>.ts.net:8734/`. The installed `tailscale` daemon does this. m4code does not embed `tsnet`.

**Auth.** The tailnet holds only the user's own devices, but the Tailscale login alone is not enough. Any web page open on one of those devices can open a WebSocket to a host, and `tailscale serve` would add the user's login to it. Any local process can also reach the host's loopback port and write that header itself. So a client needs three things. Its request must carry the `Tailscale-User-Login` of the host's own user. Its `Origin` must be the host's own origin, the public address, or a paired peer's origin, when it sends one. And it must present a token the host issued to it: same-origin web clients send the `HttpOnly` cookie on the WebSocket upgrade, while cross-origin web clients and remote desktops send the token in the first `host/hello` frame (never in the URL query). A client gets its token once via QR code or a 6-digit pairing code confirmed on the host. The host keeps a list of issued tokens (up to 16) and can revoke each one.

**Discovery.** A desktop reads `tailscale status --json` and probes each online peer of the same user at `https://<peer>.<tailnet>.ts.net:8734/m4code/info`. The browser asks the user for one machine's name once (or connects back to the host that served it), and that host reports the user's other m4code hosts.

**Sync.** A client gets a snapshot of a session when it opens it, then live updates. Clients cache nothing. A machine that is asleep or closed shows as offline with no sessions.

**Concurrency.** Any connected client can send a prompt, and the host queues prompts in arrival order. The first answer to a permission or question wins, and the other clients see it resolved.

**Sidebar.** Projects from all machines are merged by their normalized `origin` remote, for example `github.com/m4rocks/m4code`. Each session shows a badge for its machine. A repository with no remote stays a separate project per machine. A session always runs on the machine that owns it.

**Versions.** The public address serves one client build, and machines run whatever version they have installed. The host advertises a protocol version and a set of capabilities. The client hides what a host lacks and asks the user to update a host that is too old.

## Protocol

Chat already crosses a process boundary as ACP. The protocol forwards ACP session updates for chat and adds methods grouped by area for the rest:

- workspace: projects, sessions, worktrees, settings
- git: status, diff, stage, commit, branches
- files: read, write, list and watch inside a project
- terminal: open, keystrokes in, changed screen rows out, resize, close
- language servers: the host runs the server and passes its messages through
- GitHub: the queries behind the GitHub pane

Attachments upload to the host. File links in remote sessions open the host's file through the files messages.

## Work order

1. **Wasm spike.** Done in [spikes/web](../../spikes/web/README.md). GPUI and gpui-kit draw a fake thread in a browser. The web build needs nightly Rust, cross-origin isolation headers and bundled fonts. `gpui-component` leaves out tree-sitter on wasm, so the host sends highlighted spans for the browser.
2. **Protocol.** Drafted in [remote-protocol.md](remote-protocol.md).
3. **Split.** Started: the `protocol/` crate holds the conversation model, `host/hello` and the session messages, with a `Mirror` a client keeps current. Next, move harness runners, git, the terminal, files and language servers behind the host. The desktop UI moves to the in-process transport. Behavior does not change in this step.
4. **Network.** Add the WebSocket transport, `tailscale serve` setup, the login check and discovery.
5. **Web client.** Make the UI responsive for mobile screens, build the client for wasm, serve it at the public address, and retire `mobile/` once it reaches parity.
6. **Merged projects.** Group projects by remote and add machine badges.

## Known costs

- The UI calls the runtime directly today. For example, `src/thread/review.rs` and `src/panels/attachments.rs` read files with `std::fs`. Step 3 touches most of the app.
- Each host needs MagicDNS and HTTPS certificates enabled on the tailnet.
- The terminal and language servers send a lot of traffic. Their latency needs measuring.
- The web client downloads about 5.3 MB gzipped before it draws anything.
- The web build needs a nightly toolchain, so CI needs one too.
- Mobile browser behavior in `gpui-pre-web` (touch scrolling, soft keyboards, safe areas, and WebGPU or WebGL2 on iOS Safari and Android Chrome) is not tested yet.
