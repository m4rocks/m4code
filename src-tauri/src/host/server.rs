//! HTTP and WebSocket transport. Binds loopback by default; any other address needs `--allow-bind`, because a port
//! opened by accident is the one mistake this app cannot take back (issue §5).

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path as UrlPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;

use super::Host;
use super::auth::Identity;
use super::outbox::{Outbox, Outgoing};
use super::rpc::{self, Client};
use super::terminals;
use crate::harness::thread::Entry;
use crate::protocol::{Event, RpcError, PROTOCOL_VERSION, ensure_protocol_version};

const MAX_FRAME: usize = 8 * 1024 * 1024;
const MAX_UPLOAD: usize = 50 * 1024 * 1024;

/// Answers that may wait for one socket. Events wait in its `Outbox` instead.
const OUT_QUEUE: usize = 1024;

/// How long a reply or an event may wait for a socket that is not reading it.
const SEND_TIMEOUT: Duration = Duration::from_secs(30);

/// How often a paired device is checked again, so a revoked one loses a socket that went quiet before its next call.
const REVALIDATE: Duration = Duration::from_secs(30);

/// Default port for the automatic Tailnet listener so other machines and hosted web clients have a stable address.
/// The port the host takes on the tailnet, and serves HTTPS on through `tailscale serve`. A dev build has its own: the
/// serve setting is the machine's, so sharing the port would point the installed app's address at the dev host.
pub const DEFAULT_TAILNET_PORT: u16 = if crate::datadir::DEV { 8735 } else { 8734 };

pub struct Bound {
    pub addr: SocketAddr,
    /// Reachable address for remote clients over Tailscale (either `--bind` itself or the auto-bound Tailnet listener).
    pub remote_addr: Option<SocketAddr>,
}

/// Snapshot of Tailscale CLI presence, tailnet connectivity, and DNS name on this machine.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TailscaleInfo {
    pub installed: bool,
    pub connected: bool,
    pub ipv4: Option<String>,
    pub dns_name: Option<String>,
}

/// Locates the `tailscale` CLI: on PATH, in standard install paths (a GUI-launched macOS app has a minimal PATH and
/// `Tailscale.app` bundles its own CLI), or (when `allow_login_shell` is true) in the user's login shell PATH.
fn locate_tailscale(allow_login_shell: bool) -> Option<std::path::PathBuf> {
    #[cfg(target_os = "macos")]
    const FALLBACKS: &[&str] = &[
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
    ];
    #[cfg(windows)]
    const FALLBACKS: &[&str] = &[r"C:\Program Files\Tailscale\tailscale.exe"];
    #[cfg(not(any(target_os = "macos", windows)))]
    const FALLBACKS: &[&str] = &[];

    locate_tailscale_in(which::which("tailscale").ok(), FALLBACKS)
        .or_else(|| allow_login_shell.then(|| crate::platform::find_executable("tailscale")).flatten())
}

fn locate_tailscale_in(from_path: Option<std::path::PathBuf>, fallbacks: &[&str]) -> Option<std::path::PathBuf> {
    from_path.or_else(|| fallbacks.iter().map(std::path::PathBuf::from).find(|p| p.is_file()))
}

fn tailscale_cmd(exe: &std::path::Path) -> std::process::Command {
    #[allow(unused_mut)]
    let mut cmd = std::process::Command::new(exe);
    // Without a TTY (e.g. launched from Finder/Dock), `Tailscale.app/Contents/MacOS/Tailscale` tries to start the GUI
    // app instead of running as the CLI unless `TAILSCALE_BE_CLI=1` is set.
    #[cfg(target_os = "macos")]
    cmd.env("TAILSCALE_BE_CLI", "1");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

/// Inspects `tailscale status --json` so the host knows whether Tailscale is installed, connected, and has a MagicDNS
/// hostname suitable for `tailscale serve`.
pub fn tailscale_info() -> TailscaleInfo {
    let Some(exe) = locate_tailscale(true) else {
        return TailscaleInfo::default();
    };
    let mut info = TailscaleInfo { installed: true, ..Default::default() };
    let Ok(output) = tailscale_cmd(&exe).args(["status", "--json"]).output() else {
        return info;
    };
    if !output.status.success() {
        return info;
    }
    let Ok(parsed) = serde_json::from_slice::<Value>(&output.stdout) else {
        return info;
    };
    parse_tailscale_status_json(&parsed, &mut info);
    info
}

fn parse_tailscale_status_json(parsed: &Value, info: &mut TailscaleInfo) {
    let running = parsed["BackendState"].as_str() == Some("Running");
    let self_node = &parsed["Self"];
    let online = self_node["Online"].as_bool().unwrap_or(running);
    info.connected = running && online;
    if let Some(dns) = self_node["DNSName"].as_str() {
        let trimmed = dns.trim().trim_end_matches('.');
        if !trimmed.is_empty() {
            info.dns_name = Some(trimmed.to_string());
        }
    }
    if let Some(ips) = self_node["TailscaleIPs"].as_array() {
        for ip in ips.iter().filter_map(|v| v.as_str()) {
            if let Ok(v4) = ip.trim().parse::<std::net::Ipv4Addr>()
                && is_safe_bind(&SocketAddr::from((v4, 0)))
            {
                info.ipv4 = Some(v4.to_string());
                break;
            }
        }
    }
}

/// Configures `tailscale serve --bg --https=8734` (8735 for a dev build) in front of the host's loopback HTTP listener so hosted HTTPS web
/// clients (including Chrome on Android and Safari on iOS) can connect over Tailscale with a trusted Let's Encrypt cert
/// without colliding with port 443.
pub fn enable_tailscale_https(local_port: u16, dns_name: &str) -> Result<String, String> {
    let exe = locate_tailscale(true).ok_or_else(|| "Could not find the tailscale CLI.".to_string())?;
    let https_flag = format!("--https={DEFAULT_TAILNET_PORT}");
    let target = format!("http://127.0.0.1:{local_port}");
    let output = tailscale_cmd(&exe)
        .args(["serve", "--bg", &https_flag, &target])
        .output()
        .map_err(|e| format!("Could not run tailscale serve: {e}"))?;
    if output.status.success() {
        return Ok(format!("https://{dns_name}:{DEFAULT_TAILNET_PORT}"));
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = if !stderr.is_empty() { stderr } else if !stdout.is_empty() { stdout } else { "tailscale serve exited with an error".to_string() };
    Err(detail)
}

/// Listens on the machine's Tailscale address as well as loopback, so other desktops and hosted web clients reach a
/// loopback host over the tailnet without CLI flags. Takes the stable port when it is free, any port otherwise.
pub async fn serve_tailnet(host: Arc<Host>, ip: std::net::Ipv4Addr) -> std::io::Result<SocketAddr> {
    let listener = match tokio::net::TcpListener::bind(SocketAddr::from((ip, DEFAULT_TAILNET_PORT))).await {
        Ok(l) => l,
        Err(_) => tokio::net::TcpListener::bind(SocketAddr::from((ip, 0))).await?,
    };
    let local = listener.local_addr()?;
    tracing::info!(%local, "listening on Tailscale interface");
    tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, router(host).into_make_service_with_connect_info::<SocketAddr>()).await {
            tracing::error!("tailnet server stopped: {error}");
        }
    });
    Ok(local)
}

pub async fn serve(host: Arc<Host>, addr: SocketAddr, allow_any_bind: bool) -> Result<(Bound, tokio::task::JoinHandle<()>), String> {
    if !allow_any_bind && !is_safe_bind(&addr) {
        return Err(format!("Refusing to listen on {addr}: only loopback and Tailscale (100.64.0.0/10) addresses are allowed without --allow-bind."));
    }
    let listener = tokio::net::TcpListener::bind(addr).await.map_err(|e| format!("Could not listen on {addr}: {e}"))?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    // A previous background Serve rule can still forward to a reused loopback port after restart.
    let local_only = addr.ip().is_loopback() && !host.settings().tailscale_serve;
    let mut app = router(host);
    if local_only {
        app = app.layer(axum::middleware::from_fn(local_requests_only));
    }
    // A loopback host gets its tailnet address later, from `host::expose_on_tailnet`, once Tailscale is up.
    let remote_addr = if addr.ip().is_loopback() { None } else { Some(addr) };
    let task = tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await {
            tracing::error!("server stopped: {error}");
        }
    });
    Ok((Bound { addr, remote_addr }, task))
}

async fn local_requests_only(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let headers = req.headers();
    if ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "tailscale-user-login"]
        .iter().any(|key| headers.contains_key(*key))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(req).await
}

pub fn is_safe_bind(addr: &SocketAddr) -> bool {
    match addr.ip() {
        std::net::IpAddr::V4(ip) => ip.is_loopback() || (ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1])),
        std::net::IpAddr::V6(ip) => ip.is_loopback() || ip.segments()[0] == 0xfd7a,
    }
}

pub fn router(host: Arc<Host>) -> Router {
    Router::new()
        .route("/.well-known/m4code/host", get(descriptor))
        .route("/ws", get(websocket))
        .route("/desktop-update", post(desktop_update))
        // The body limit is raised here and nowhere else: axum's 2 MB default would refuse an upload before `upload`
        // ever sees it, and only attachments are that large.
        .route("/attachments", post(upload).layer(DefaultBodyLimit::max(MAX_UPLOAD)))
        .route("/attachments/{id}", get(download))
        .route("/files/image", get(download_image))
        .route("/pair", post(pair))
        .route("/sync", post(peer_sync))
        .route("/sync/v2", post(peer_sync))
        .route("/session-sync", post(session_sync))
        .route("/session-sync/v2", post(session_sync))
        .route("/peer-code", post(peer_code))
        .route("/peer-invite", post(peer_invite))
        .route("/peer-unlink", post(peer_unlink))
        .route("/peer-bridge", post(peer_bridge))
        // Hosted web clients and remote desktops connect cross-origin over the tailnet using bearer tokens.
        .layer(
            tower_http::cors::CorsLayer::new()
                .allow_origin(tower_http::cors::AllowOrigin::mirror_request())
                .allow_methods([axum::http::Method::GET, axum::http::Method::POST, axum::http::Method::OPTIONS])
                .allow_credentials(true)
                .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE, FILE_NAME])
                .expose_headers([FILE_NAME]),
        )
        // Chromium (Desktop + Android) sends a Private Network Access preflight when an HTTPS public origin (e.g.
        // Vercel) calls a Tailnet `100.64.0.0/10` host; answer with `Access-Control-Allow-Private-Network: true`.
        .layer(axum::middleware::from_fn(private_network_access))
        .with_state(host)
}

/// A paired device, cookie or browser request must never be able to shut down the host.
async fn desktop_update(
    State(host): State<Arc<Host>>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> StatusCode {
    if !peer.ip().is_loopback() || headers.contains_key(header::ORIGIN) || headers.contains_key(header::COOKIE)
        || !matches!(identify(&host, &headers, None), Ok((Identity { device: None, .. }, _)))
    {
        return StatusCode::FORBIDDEN;
    }
    let Some(exit) = host.update_exit.get() else { return StatusCode::NOT_FOUND };
    if host.prepare_update().await.is_err() {
        return StatusCode::CONFLICT;
    }
    exit.notify_one();
    StatusCode::NO_CONTENT
}

async fn private_network_access(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let requested = req
        .headers()
        .get("access-control-request-private-network")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("true"));
    let mut res = next.run(req).await;
    if requested {
        res.headers_mut().insert(
            header::HeaderName::from_static("access-control-allow-private-network"),
            HeaderValue::from_static("true"),
        );
    }
    res
}

async fn descriptor(State(host): State<Arc<Host>>) -> impl IntoResponse {
    axum::Json(host.descriptor())
}

#[derive(Deserialize)]
struct TokenQuery {
    token: Option<String>,
    protocol: Option<u32>,
}

/// The desktop window's origins (and the Vite dev server's), which may use cookie auth cross-origin.
const WINDOW_ORIGINS: [&str; 5] = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", "http://localhost:1420", "http://127.0.0.1:1420"];

/// The caller, from `?token=`, a bearer header or the cookie, with the token it presented so a socket can check again
/// that its device is still paired. Cookie auth requires the host's own origin or a window origin (CSRF defence);
/// explicit bearer/query tokens are never attached ambiently by a browser, so hosted web clients on any origin may
/// connect to a desktop host over the tailnet.
fn identify(host: &Host, headers: &HeaderMap, query: Option<&str>) -> Result<(Identity, String), (StatusCode, &'static str)> {
    let explicit = query.map(String::from)
        .or_else(|| headers.get(header::AUTHORIZATION).and_then(|h| h.to_str().ok()).and_then(|h| h.strip_prefix("Bearer ")).map(String::from));
    let token = match explicit {
        Some(token) => token,
        None => {
            if let Some(origin) = headers.get(header::ORIGIN).and_then(|o| o.to_str().ok()) {
                let own = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
                let same = origin.split("://").nth(1) == Some(own);
                if !same && !WINDOW_ORIGINS.contains(&origin) {
                    return Err((StatusCode::FORBIDDEN, "That origin may not connect to this host."));
                }
            }
            let Some(token) = cookie(headers, "m4code_token") else {
                return Err((StatusCode::UNAUTHORIZED, "Pair this device first."));
            };
            token
        }
    };
    let identity = host.auth.check(&host.db, &token).ok_or((StatusCode::UNAUTHORIZED, "This device is not paired, or its pairing was revoked."))?;
    Ok((identity, token))
}

/// `identify`, refusing a device that lacks `scope`, as `rpc::dispatch` does for a call.
fn identify_for(host: &Host, headers: &HeaderMap, query: Option<&str>, scope: &str) -> Result<(), (StatusCode, &'static str)> {
    let (identity, _) = identify(host, headers, query)?;
    if identity.allows(scope) { Ok(()) } else { Err((StatusCode::FORBIDDEN, "This device may not do that.")) }
}

fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('=')).find(|(k, _)| *k == name).map(|(_, v)| v.to_string())
}

async fn websocket(State(host): State<Arc<Host>>, headers: HeaderMap, Query(query): Query<TokenQuery>, upgrade: WebSocketUpgrade) -> Response {
    if query.protocol != Some(PROTOCOL_VERSION) {
        return (StatusCode::UPGRADE_REQUIRED, "Update m4code").into_response();
    }
    let (identity, token) = match identify(&host, &headers, query.token.as_deref()) {
        Ok(pair) => pair,
        Err((status, why)) => return (status, why).into_response(),
    };
    upgrade.max_message_size(MAX_FRAME).on_upgrade(move |socket| connection(host, socket, identity, token))
}

struct ConnectionGuard {
    host: Arc<Host>,
    connection: String,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.host.unregister_device_connection(&self.connection);
        self.host.clear_connection_viewing(&self.connection);
    }
}

/// One socket, from upgrade to close. Its id names it for terminals, and it ends when the device's token stops
/// being valid or the client goes away.
async fn connection(host: Arc<Host>, socket: WebSocket, identity: Identity, token: String) {
    let (mut sink, mut stream) = socket.split();
    let (out_tx, mut out_rx) = tokio::sync::mpsc::channel::<String>(OUT_QUEUE);
    // One event at a time: what is still in the outbox can be replaced by something newer, what is in here cannot.
    let (event_tx, mut event_rx) = tokio::sync::mpsc::channel::<String>(1);
    let writer = tokio::spawn(async move {
        // Neither holds the other up: not a large answer the events, nor a stream of events an answer.
        while let Some(text) = tokio::select! {
            Some(text) = out_rx.recv() => Some(text),
            Some(text) = event_rx.recv() => Some(text),
            else => None,
        } {
            if sink.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });
    let connection = uuid::Uuid::now_v7().to_string();
    if let Some(device_id) = identity.device.as_deref() {
        host.register_device_connection(&connection, device_id);
    }
    let _connection_guard = ConnectionGuard { host: host.clone(), connection: connection.clone() };
    let scopes = identity.scopes.clone();
    let client = Arc::new(tokio::sync::Mutex::new(Client { connection: connection.clone(), identity, subscriptions: Default::default(), appends: false, lazy_images: false }));
    let outbox = Arc::new(Waiting::default());
    let forward = tokio::spawn(forward(host.subscribe(), connection.clone(), client.clone(), outbox.clone(), event_tx));
    // The revoke count this socket's token was last checked at. Every frame used to ask the store, which for a paired
    // device is a read and a write per keystroke in a terminal; now only a revoke sends it back to the store.
    let mut checked_at: Option<u64> = None;
    let mut revalidate = tokio::time::interval(REVALIDATE);
    revalidate.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    revalidate.tick().await;
    let gone: Arc<std::sync::atomic::AtomicBool> = Default::default();
    let mut lanes = Lanes::default();
    loop {
        let message = tokio::select! {
            next = stream.next() => match next {
                Some(Ok(message)) => message,
                _ => break,
            },
            _ = revalidate.tick() => {
                if host.auth.check(&host.db, &token).is_none() {
                    break;
                }
                continue;
            }
        };
        let text = match message {
            Message::Text(text) => text.to_string(),
            Message::Close(_) => break,
            _ => continue,
        };
        // A device whose pairing was revoked loses its socket before its next call is answered.
        let epoch = crate::store::db::devices_epoch();
        if checked_at != Some(epoch) {
            if host.auth.check(&host.db, &token).is_none() {
                break;
            }
            checked_at = Some(epoch);
        }
        let Ok(request) = serde_json::from_str::<Value>(&text) else {
            send(&out_tx, json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": "Parse error"}}).to_string()).await;
            continue;
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let method = request["method"].as_str().unwrap_or_default().to_string();
        let params = request.get("params").cloned().unwrap_or(json!({}));
        if method == "ping" {
            send(&out_tx, json!({"jsonrpc": "2.0", "id": id, "result": "pong"}).to_string()).await;
            continue;
        }
        let host = host.clone();
        let client = client.clone();
        let out = out_tx.clone();
        let outbox = outbox.clone();
        let caller = terminals::Caller { connection: connection.clone(), scopes: scopes.clone(), gone: gone.clone() };
        // Each call runs on its own task so a slow one (a git push) never holds up the socket.
        // Visibility must be applied in socket order and cannot outlive the disconnect guard.
        let presence = method == "host.visibility";
        let lane = lane_of(&method, &params);
        let snapshot = matches!(method.as_str(), "threads.get" | "host.hello");
        let call = terminals::as_caller(caller, async move {
            let result = {
                let mut client = client.lock().await;
                // Subscriptions change the client; everything else only reads it, so release it before long work.
                if method.starts_with("threads.get") || method.starts_with("threads.unsubscribe") || method == "host.hello" {
                    let left = (method == "threads.unsubscribe").then(|| params["id"].as_str().unwrap_or_default().to_string());
                    let result = rpc::dispatch(&host, &mut client, &method, params).await;
                    // While the client is held, so nothing of a new subscription is dropped with it.
                    if let Some(thread) = left {
                        outbox.change(|outbox| outbox.forget(&thread));
                    }
                    result
                } else {
                    let mut snapshot = Client { connection: client.connection.clone(), identity: client.identity.clone(), subscriptions: Default::default(), appends: false, lazy_images: false };
                    drop(client);
                    rpc::dispatch(&host, &mut snapshot, &method, params).await
                }
            };
            let reply = match result {
                Ok(value) => json!({"jsonrpc": "2.0", "id": id, "result": value}),
                Err(RpcError { code, message }) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": code.rpc_code(), "message": message, "data": {"code": code}}}),
            };
            if snapshot {
                outbox.change(|outbox| outbox.snapshot(reply.to_string()));
            } else {
                send(&out, reply.to_string()).await;
            }
        });
        if presence {
            call.await;
        } else if let Some(lane) = lane {
            lanes.run(lane, call);
        } else {
            tokio::spawn(call);
        }
    }
    forward.abort();
    gone.store(true, std::sync::atomic::Ordering::SeqCst);
    // Its terminals belong to this socket: close them so no PTY outlives the connection that drove it.
    terminals::close_of(&host, &connection).await;
    super::lsp::close_of(&host, &connection);
    drop(out_tx);
    let _ = writer.await;
}

/// The calls that must run in the order they arrived: what is typed into one terminal, and its sizes. A shell that
/// stopped reading holds up its own typing alone, and never its resize or its close. And what the client follows:
/// leaving a session and coming straight back must not end with the leaving.
fn lane_of(method: &str, params: &Value) -> Option<String> {
    if matches!(method, "host.hello" | "threads.get" | "threads.unsubscribe") {
        return Some("following".into());
    }
    matches!(method, "terminal.input" | "terminal.resize").then(|| format!("{method} {}", params["id"].as_str().unwrap_or_default()))
}

type LaneCall = futures::future::BoxFuture<'static, ()>;

/// One socket's ordered calls, a task per lane that ends once it has nothing left to run.
#[derive(Default)]
struct Lanes(Arc<std::sync::Mutex<std::collections::HashMap<String, std::collections::VecDeque<LaneCall>>>>);

impl Lanes {
    fn run(&mut self, lane: String, call: impl Future<Output = ()> + Send + 'static) {
        let mut lanes = self.0.lock().unwrap();
        // A lane is in the map for as long as its task runs, so a waiting call always has one to take it.
        if let Some(waiting) = lanes.get_mut(&lane) {
            waiting.push_back(Box::pin(call));
            return;
        }
        lanes.insert(lane.clone(), Default::default());
        drop(lanes);
        let lanes = self.0.clone();
        let mut next: LaneCall = Box::pin(call);
        tokio::spawn(async move {
            loop {
                next.await;
                let mut lanes = lanes.lock().unwrap();
                match lanes.get_mut(&lane).and_then(std::collections::VecDeque::pop_front) {
                    Some(call) => next = call,
                    None => {
                        lanes.remove(&lane);
                        break;
                    }
                }
            }
        });
    }
}

/// The text one socket last got for the message each thread is still writing. A reply goes out many times a second while
/// it streams, and whole each time would cost a phone the square of its length; what was added since says the same.
#[derive(Default)]
struct SentText(std::collections::HashMap<String, (u32, bool, String)>);

impl SentText {
    /// A message's text, and whether it is a thought: the entries that grow a few words at a time.
    fn growing(entry: &Entry) -> Option<(bool, &String)> {
        match entry {
            Entry::Agent(text) => Some((false, text)),
            Entry::Thought(text) => Some((true, text)),
            _ => None,
        }
    }

    /// The event as only its new text, when this socket has the rest.
    fn append(&self, event: &Event) -> Option<Event> {
        let Event::Entry { thread_id, index, entry, origin: None } = event else { return None };
        let (thought, text) = Self::growing(entry)?;
        let (at, was_thought, had) = self.0.get(thread_id)?;
        let added = (at == index && *was_thought == thought).then(|| text.strip_prefix(had.as_str()))??;
        Some(Event::Append { thread_id: thread_id.clone(), index: *index, at: had.encode_utf16().count() as u32, text: added.to_string() })
    }

    /// Call once the event is on its way: what was dropped instead is still owed, and goes with the next one.
    fn remember(&mut self, event: Event) {
        match event {
            Event::Entry { thread_id, index, entry, .. } => match entry {
                Entry::Agent(text) => drop(self.0.insert(thread_id, (index, false, text))),
                Entry::Thought(text) => drop(self.0.insert(thread_id, (index, true, text))),
                _ => {}
            },
            Event::Truncate { thread_id, .. } => drop(self.0.remove(&thread_id)),
            _ => {}
        }
    }
}

fn resync() -> String {
    json!({"jsonrpc": "2.0", "method": "resync", "params": {}}).to_string()
}

/// One socket's outbox, and the wake-up for the task that empties it.
#[derive(Default)]
struct Waiting {
    outbox: std::sync::Mutex<Outbox>,
    changed: tokio::sync::Notify,
}

impl Waiting {
    fn change(&self, change: impl FnOnce(&mut Outbox)) {
        change(&mut self.outbox.lock().unwrap());
        self.changed.notify_one();
    }
}

/// Carries events to one socket until it or the event bus is gone.
///
/// It always takes what is published, whether or not the socket has room, and never waits for another event to send
/// what is owed: a phone suspended in the middle of a turn reads its backlog on waking, and if the turn ended while it
/// slept nothing else may ever be published.
async fn forward(
    mut events: tokio::sync::broadcast::Receiver<super::Published>,
    connection: String,
    client: Arc<tokio::sync::Mutex<Client>>,
    waiting: Arc<Waiting>,
    socket: tokio::sync::mpsc::Sender<String>,
) {
    let mut sent = SentText::default();
    loop {
        let owed = !waiting.outbox.lock().unwrap().is_empty();
        tokio::select! {
            room = socket.reserve(), if owed => {
                let Ok(room) = room else { return };
                let next = waiting.outbox.lock().unwrap().next();
                match next {
                    Some(Outgoing::Event { event, appends }) => {
                        let append = if appends { sent.append(&event) } else { None };
                        room.send(json!({"jsonrpc": "2.0", "method": "event", "params": append.as_ref().unwrap_or(&*event)}).to_string());
                        if appends {
                            sent.remember(*event);
                        }
                    }
                    Some(Outgoing::Snapshot(reply)) => room.send(reply),
                    Some(Outgoing::Resync) => room.send(resync()),
                    None => {}
                }
            }
            _ = waiting.changed.notified() => {}
            received = events.recv() => match received {
                Ok(published) if published.native_only => {}
                Ok(mut published) => {
                    if published.socket.as_ref().is_some_and(|socket| *socket != connection) {
                        continue;
                    }
                    let Some(thread) = &published.thread else {
                        waiting.outbox.lock().unwrap().event(published.event, false);
                        continue;
                    };
                    // Held until the event is in, so leaving the conversation drops it with the rest.
                    let client = client.lock().await;
                    if client.subscriptions.contains(thread) {
                        if client.lazy_images && let Event::Entry { entry, .. } = &mut published.event {
                            entry.strip_images();
                        }
                        waiting.outbox.lock().unwrap().event(published.event, client.appends);
                    }
                }
                // A client that fell behind reloads everything rather than missing events.
                Err(RecvError::Lagged(_)) => waiting.outbox.lock().unwrap().missed(),
                Err(RecvError::Closed) => return,
            }
        }
    }
}

/// Send one message, giving up on a socket that has not taken it in time: a hung writer must not pin a task forever.
async fn send(out: &tokio::sync::mpsc::Sender<String>, text: String) {
    if tokio::time::timeout(SEND_TIMEOUT, out.send(text)).await.is_err() {
        tracing::debug!("a client did not take its message in time");
    }
}

async fn upload(State(host): State<Arc<Host>>, headers: HeaderMap, body: Bytes) -> Response {
    if let Err((status, why)) = identify_for(&host, &headers, None, "write") {
        return (status, why).into_response();
    }
    if body.len() > MAX_UPLOAD {
        return (StatusCode::PAYLOAD_TOO_LARGE, "Attachments are limited to 50 MB.").into_response();
    }
    // Hashing and writing up to 50 MB is blocking work: off the async workers, so the sockets they serve keep moving.
    let name = headers.get(FILE_NAME).and_then(|v| v.to_str().ok()).map(percent_decode).unwrap_or_else(|| "file".into());
    let mime = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("application/octet-stream").to_string();
    let attachment = crate::protocol::Attachment { id: uuid::Uuid::now_v7().to_string(), name, mime, bytes: body.len() as u64 };
    let stored = {
        let attachment = attachment.clone();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            use sha2::{Digest, Sha256};
            let sha: String = Sha256::digest(&body).iter().map(|b| format!("{b:02x}")).collect();
            let path = host.blob_path(&sha);
            // The file and its row go in together: the sweep would delete a file it finds no row for.
            let _blobs = host.blobs.lock().unwrap();
            if !path.exists() {
                // Written beside it first, so a host that stops halfway never leaves half a file under its hash.
                let partial = path.with_extension("partial");
                std::fs::write(&partial, &body).and_then(|()| std::fs::rename(&partial, &path)).map_err(|error| error.to_string())?;
            }
            host.db.add_attachment(&attachment.id, &sha, &attachment.name, &attachment.mime, attachment.bytes);
            Ok(())
        })
        .await
    };
    match stored {
        Ok(Ok(())) => axum::Json(attachment).into_response(),
        Ok(Err(error)) => (StatusCode::INTERNAL_SERVER_ERROR, format!("Could not store the file: {error}")).into_response(),
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, format!("Could not store the file: {error}")).into_response(),
    }
}

/// An attachment's file name, on an upload and on its download.
const FILE_NAME: axum::http::HeaderName = axum::http::HeaderName::from_static("x-file-name");

fn percent_decode(text: &str) -> String {
    url::form_urlencoded::parse(format!("n={text}").as_bytes()).next().map(|(_, v)| v.into_owned()).unwrap_or_else(|| text.into())
}

async fn download(State(host): State<Arc<Host>>, headers: HeaderMap, Query(query): Query<TokenQuery>, UrlPath(id): UrlPath<String>) -> Response {
    if let Err((status, why)) = identify_for(&host, &headers, query.token.as_deref(), "read") {
        return (status, why).into_response();
    }
    let found = host.db.lock().query_row("SELECT sha256, mime, name FROM attachments WHERE id = ?1", [&id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))).ok();
    let Some((sha, mime, name)) = found else { return (StatusCode::NOT_FOUND, "No such attachment.").into_response() };
    // The name goes back the way it came in, form-encoded, so a queued message can be put back in the composer whole.
    let name: String = url::form_urlencoded::byte_serialize(name.as_bytes()).collect();
    match tokio::fs::read(host.blob_path(&sha)).await {
        // An attachment's id never names other bytes, so the client that fetched it once keeps it.
        Ok(bytes) => ([(header::CONTENT_TYPE, mime), (FILE_NAME, name), (header::CACHE_CONTROL, "private, max-age=31536000, immutable".into())], bytes).into_response(),
        Err(_) => (StatusCode::GONE, "That attachment expired.").into_response(),
    }
}

#[derive(Deserialize)]
struct ImageFileQuery {
    path: String,
    #[serde(default)]
    token: Option<String>,
}

fn image_mime(path: &std::path::Path) -> Option<&'static str> {
    match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("png") => Some("image/png"),
        Some("jpg" | "jpeg") => Some("image/jpeg"),
        Some("gif") => Some("image/gif"),
        Some("webp") => Some("image/webp"),
        Some("bmp") => Some("image/bmp"),
        Some("ico") => Some("image/x-icon"),
        Some("avif") => Some("image/avif"),
        Some("svg") => Some("image/svg+xml"),
        _ => None,
    }
}

async fn download_image(State(host): State<Arc<Host>>, headers: HeaderMap, Query(query): Query<ImageFileQuery>) -> Response {
    if let Err((status, why)) = identify_for(&host, &headers, query.token.as_deref(), "read") {
        return (status, why).into_response();
    }
    let path = match super::workers::files::guarded_image(&host, &query.path) {
        Ok(path) => path,
        Err(err) => return (StatusCode::FORBIDDEN, err.message).into_response(),
    };
    let Some(mime) = image_mime(&path) else {
        return (StatusCode::UNSUPPORTED_MEDIA_TYPE, "Not a supported image file.").into_response();
    };
    let Ok(meta) = tokio::fs::metadata(&path).await else {
        return (StatusCode::NOT_FOUND, "Image not found.").into_response();
    };
    if !meta.is_file() {
        return (StatusCode::NOT_FOUND, "Image not found.").into_response();
    }
    if meta.len() > MAX_UPLOAD as u64 {
        return (StatusCode::PAYLOAD_TOO_LARGE, "Image is too large.").into_response();
    }
    match tokio::fs::read(&path).await {
        Ok(bytes) => (
            [
                (header::CONTENT_TYPE, mime),
                (header::HeaderName::from_static("content-security-policy"), "sandbox"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "Image not found.").into_response(),
    }
}

#[derive(Deserialize)]
struct PairBody {
    code: String,
    name: String,
    #[serde(default)]
    peer: Option<super::peers::PeerBacklink>,
    /// The token this client held here before, if any.
    #[serde(default)]
    replaces: Option<String>,
}

/// Redeem a pairing code. Unauthenticated by design; the code is the credential. Returns the bearer token and host
/// metadata so hosted web clients and remote desktops can connect cross-origin over the tailnet. If the caller sends a
/// `peer` backlink, this host automatically links back to it so device-to-device pairing is bi-directional. A client
/// pairing again gives up the device its old token (sent, or its cookie) named, so it is listed once.
async fn pair(State(host): State<Arc<Host>>, headers: HeaderMap, axum::Json(body): axum::Json<PairBody>) -> Response {
    let replaces = body.replaces.clone().or_else(|| cookie(&headers, "m4code_token"));
    let replaced = replaces.as_deref().and_then(|token| host.auth.check(&host.db, token)).and_then(|identity| identity.device);
    match host.auth.redeem(&host.db, &body.code, &body.name, replaces.as_deref()) {
        Ok((device_id, token)) => {
            if let Some(backlink) = body.peer {
                super::peers::accept_backlink(&host, backlink, device_id).await;
            } else if let Some(old) = replaced {
                super::peers::move_return_device(&host, &old, &device_id);
            }
            let cookie = format!("m4code_token={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000");
            let mut response = axum::Json(json!({
                "token": token,
                "hostName": host.host_name,
                "environmentId": host.environment_id,
                "address": host.pair_address(),
            })).into_response();
            if let Ok(value) = HeaderValue::from_str(&cookie) {
                response.headers_mut().insert(header::SET_COOKIE, value);
            }
            response
        }
        Err(why) => (StatusCode::FORBIDDEN, axum::Json(json!({"error": why}))).into_response(),
    }
}

fn require_orchestrate(host: &Host, headers: &HeaderMap) -> Result<Identity, (StatusCode, &'static str)> {
    let (identity, _) = identify(host, headers, None)?;
    if !identity.allows("orchestrate") {
        return Err((StatusCode::FORBIDDEN, "This device lacks orchestrate permission."));
    }
    Ok(identity)
}

async fn session_sync(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<serde_json::Value>,
) -> Response {
    if let Err(err) = ensure_protocol_version(&body) {
        return (StatusCode::BAD_REQUEST, axum::Json(json!({"error": err.message}))).into_response();
    }
    let identity = match require_orchestrate(&host, &headers) {
        Ok(identity) => identity,
        Err((status, why)) => return (status, axum::Json(json!({"error": why}))).into_response(),
    };
    let Some(sender) = super::peers::authenticated_sender(&host, identity.device.as_deref()) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    match tokio::task::spawn_blocking(move || super::replication::peer_read(&host, &sender, body)).await {
        Ok(Ok(reply)) => axum::Json(reply).into_response(),
        Ok(Err(err)) => (StatusCode::BAD_REQUEST, axum::Json(json!({"error": err.message}))).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn peer_sync(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<serde_json::Value>,
) -> Response {
    let identity = match require_orchestrate(&host, &headers) {
        Ok(identity) => identity,
        Err((status, why)) => return (status, axum::Json(json!({"error": why}))).into_response(),
    };
    if let Err(err) = ensure_protocol_version(&body) {
        return (StatusCode::BAD_REQUEST, axum::Json(json!({"error": err.message}))).into_response();
    }
    let mut payload = match serde_json::from_value::<super::peers::SyncPayload>(body) {
        Ok(payload) => payload,
        Err(err) => return (StatusCode::BAD_REQUEST, axum::Json(json!({"error": err.to_string()}))).into_response(),
    };
    payload.from_environment_id =
        super::peers::authenticated_sender(&host, identity.device.as_deref()).unwrap_or_default();
    let (reply, _) = super::peers::apply_sync_payload(&host, payload).await;
    axum::Json(reply).into_response()
}

async fn peer_code(State(host): State<Arc<Host>>, headers: HeaderMap) -> Response {
    if let Err((status, why)) = require_orchestrate(&host, &headers) {
        return (status, axum::Json(json!({"error": why}))).into_response();
    }
    match super::peers::invite_peer(&host, &host.environment_id, 0).await {
        Ok(invite) => axum::Json(invite).into_response(),
        Err(err) => (StatusCode::INTERNAL_SERVER_ERROR, axum::Json(json!({"error": err.message}))).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerInviteBody {
    host_id: String,
    #[serde(default)]
    hops: u8,
}

async fn peer_invite(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<PeerInviteBody>,
) -> Response {
    if let Err((status, why)) = require_orchestrate(&host, &headers) {
        return (status, axum::Json(json!({"error": why}))).into_response();
    }
    match super::peers::invite_peer(&host, &body.host_id, body.hops).await {
        Ok(invite) => axum::Json(invite).into_response(),
        Err(err) => (StatusCode::BAD_GATEWAY, axum::Json(json!({"error": err.message}))).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerUnlinkBody {
    environment_id: String,
}

async fn peer_unlink(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<PeerUnlinkBody>,
) -> Response {
    let identity = match require_orchestrate(&host, &headers) {
        Ok(identity) => identity,
        Err((status, why)) => return (status, axum::Json(json!({"error": why}))).into_response(),
    };
    super::peers::handle_remote_unlink(&host, &body.environment_id, identity.device.as_deref());
    axum::Json(json!({"ok": true})).into_response()
}

async fn peer_bridge(
    State(host): State<Arc<Host>>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<super::bridge::PeerBridgeRequest>,
) -> Response {
    if let Err((status, why)) = require_orchestrate(&host, &headers) {
        return (status, axum::Json(json!({"error": why}))).into_response();
    }
    match super::bridge::handle_peer(&host, body).await {
        Ok(text) => axum::Json(json!({"ok": true, "text": text})).into_response(),
        Err(text) => axum::Json(json!({"ok": false, "text": text})).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_growing_message_goes_out_as_what_was_added_and_anything_else_whole() {
        let entry = |thread: &str, index, entry| Event::Entry { thread_id: thread.into(), index, entry, origin: None };
        let agent = |text: &str| Entry::Agent(text.into());
        let mut sent = SentText::default();
        assert!(sent.append(&entry("t", 3, agent("Hé 👋"))).is_none(), "nothing went out yet");
        sent.remember(entry("t", 3, agent("Hé 👋")));
        // The client counts in UTF-16, where the emoji is two.
        let Some(Event::Append { index: 3, at: 5, text, .. }) = sent.append(&entry("t", 3, agent("Hé 👋 there"))) else { panic!() };
        assert_eq!(text, " there");
        // Not remembered: that one was dropped on the way, so the next still builds on what the client has.
        let Some(Event::Append { at: 5, text, .. }) = sent.append(&entry("t", 3, agent("Hé 👋 there you"))) else { panic!() };
        assert_eq!(text, " there you");
        for whole in [
            entry("t", 3, agent("Rewritten")),
            entry("t", 4, agent("Hé 👋 there")),
            entry("t", 3, Entry::Thought("Hé 👋 there".into())),
            entry("other", 3, agent("Hé 👋 there")),
            Event::Entry { thread_id: "t".into(), index: 3, entry: agent("Hé 👋 there"), origin: Some(crate::protocol::EntryOrigin::Steer) },
        ] {
            assert!(sent.append(&whole).is_none(), "{whole:?}");
        }
        sent.remember(Event::Truncate { thread_id: "t".into(), len: 3 });
        assert!(sent.append(&entry("t", 3, agent("Hé 👋 there"))).is_none(), "the client dropped that entry");
    }

    #[tokio::test]
    async fn only_the_local_desktop_can_release_an_idle_background_host() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_owned()).unwrap();
        let lock = crate::datadir::lock(dir.path(), Duration::ZERO).unwrap().unwrap();
        let (bound, server) = serve(host.clone(), "127.0.0.1:0".parse().unwrap(), false).await.unwrap();
        let request = |token: String| {
            let data = dir.path().to_owned();
            tokio::task::spawn_blocking(move || super::super::release_for_update(&data, &format!("ws://{}/ws", bound.addr), &token))
        };
        let desktop = || host.auth.bootstrap().to_string();
        // A window that owns its own host never accepts a remote shutdown request.
        assert!(request(desktop()).await.unwrap().is_err());
        let waiting = host.wait_for_desktop_update();
        tokio::pin!(waiting);
        assert!(futures::poll!(&mut waiting).is_pending());
        let (code, _) = host.auth.open_pairing();
        let (_, paired) = host.auth.redeem(&host.db, &code, "phone", None).unwrap();
        assert!(request(paired).await.unwrap().is_err());
        let thread = crate::protocol::ThreadSummary { id: "busy".into(), ..Default::default() };
        host.db.insert_thread(&thread).unwrap();
        for status in [crate::protocol::ThreadStatus::Starting, crate::protocol::ThreadStatus::Working, crate::protocol::ThreadStatus::NeedsYou] {
            host.db.set_status(&thread.id, status, None, false);
            assert!(request(desktop()).await.unwrap().unwrap_err().contains("active sessions"));
        }
        assert!(futures::poll!(&mut waiting).is_pending());
        host.db.set_status(&thread.id, crate::protocol::ThreadStatus::Idle, None, false);
        let installing = request(desktop());
        tokio::time::timeout(Duration::from_secs(3), waiting).await.unwrap();
        assert!(!installing.is_finished());
        drop(lock);
        let installer_lock = installing.await.unwrap().unwrap();
        assert!(crate::datadir::lock(dir.path(), Duration::ZERO).unwrap().is_none());
        drop(installer_lock);
        server.abort();
    }

    #[tokio::test]
    async fn disabling_remote_access_rejects_forwarded_requests_but_keeps_local_access() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_owned()).unwrap();
        assert!(host.settings().tailscale_serve);
        host.set_setting("tailscale_serve", json!(false)).unwrap();
        let (bound, server) = serve(host, "127.0.0.1:0".parse().unwrap(), false).await.unwrap();
        tokio::task::spawn_blocking(move || {
            let url = format!("http://{}/.well-known/m4code/host", bound.addr);
            assert!(ureq::get(&url).call().is_ok());
            let response = ureq::get(&url).header("x-forwarded-for", "100.64.0.2").call();
            assert!(matches!(response, Err(ureq::Error::StatusCode(403))));
        }).await.unwrap();
        server.abort();
    }

    #[test]
    fn only_loopback_and_tailnet_binds_are_safe() {
        assert!(is_safe_bind(&"127.0.0.1:1".parse().unwrap()));
        assert!(is_safe_bind(&"[::1]:1".parse().unwrap()));
        assert!(is_safe_bind(&"100.100.1.2:1".parse().unwrap()));
        assert!(!is_safe_bind(&"0.0.0.0:1".parse().unwrap()));
        assert!(!is_safe_bind(&"192.168.1.2:1".parse().unwrap()));
        assert!(!is_safe_bind(&"100.200.1.2:1".parse().unwrap()));
    }

    #[test]
    fn cross_origin_bearer_is_allowed_while_cross_origin_cookie_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let (code, _) = host.auth.open_pairing();
        let (_, token) = host.auth.redeem(&host.db, &code, "Hosted Web", None).unwrap();

        let mut bearer_headers = HeaderMap::new();
        bearer_headers.insert(header::ORIGIN, HeaderValue::from_static("https://app.m4code.dev"));
        bearer_headers.insert(header::HOST, HeaderValue::from_static("100.64.0.5:8734"));
        bearer_headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        assert!(identify(&host, &bearer_headers, None).is_ok());
        assert!(identify(&host, &HeaderMap::new(), Some(&token)).is_ok());

        let mut cookie_headers = HeaderMap::new();
        cookie_headers.insert(header::ORIGIN, HeaderValue::from_static("https://evil.example"));
        cookie_headers.insert(header::HOST, HeaderValue::from_static("100.64.0.5:8734"));
        cookie_headers.insert(
            header::COOKIE,
            HeaderValue::from_str(&format!("m4code_token={token}")).unwrap(),
        );
        let err = identify(&host, &cookie_headers, None).unwrap_err();
        assert_eq!(err.0, StatusCode::FORBIDDEN);
    }

    #[test]
    fn leaving_a_session_and_coming_back_run_in_order() {
        let lane = |method| lane_of(method, &json!({"id": "t"}));
        assert!(lane("threads.get").is_some());
        assert_eq!(lane("threads.get"), lane("threads.unsubscribe"));
        assert_eq!(lane("threads.get"), lane("host.hello"));
        assert_eq!(lane("threads.send"), None);
    }

    /// A socket following "t", with nothing read from it until the test does.
    fn forwarding(bus: &tokio::sync::broadcast::Sender<super::super::Published>) -> (Arc<Waiting>, tokio::sync::mpsc::Receiver<String>, tokio::task::JoinHandle<()>) {
        let identity = Identity { device: None, scopes: vec![] };
        let client = Client { connection: "c".into(), identity, subscriptions: ["t".to_string()].into(), appends: true, lazy_images: true };
        let waiting = Arc::new(Waiting::default());
        let (socket, read) = tokio::sync::mpsc::channel(1);
        let task = tokio::spawn(forward(bus.subscribe(), "c".into(), Arc::new(tokio::sync::Mutex::new(client)), waiting.clone(), socket));
        (waiting, read, task)
    }

    fn reply(text: &str) -> super::super::Published {
        let event = Event::Entry { thread_id: "t".into(), index: 0, entry: Entry::Agent(text.into()), origin: None };
        super::super::Published { thread: Some("t".into()), socket: None, event, native_only: false }
    }

    async fn drained(bus: &tokio::sync::broadcast::Sender<super::super::Published>) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while !bus.is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("events were left on the bus while the socket was full");
    }

    async fn read(socket: &mut tokio::sync::mpsc::Receiver<String>) -> Value {
        let text = tokio::time::timeout(Duration::from_secs(5), socket.recv()).await.expect("nothing was sent").unwrap();
        serde_json::from_str(&text).unwrap()
    }

    #[tokio::test]
    async fn a_slow_socket_skips_to_the_latest_text() {
        let (bus, _) = tokio::sync::broadcast::channel(8);
        let (_, mut socket, _) = forwarding(&bus);
        let mut text = String::from("0");
        bus.send(reply(&text)).unwrap();
        drained(&bus).await;
        for n in 1..=50 {
            text.push_str(&format!(" {n}"));
            bus.send(reply(&text)).unwrap();
            drained(&bus).await;
        }
        let first = read(&mut socket).await["params"].clone();
        let held = first["entry"]["Agent"].as_str().unwrap().to_string();
        let mut shown = held;
        let mut messages = 1;
        while shown != text {
            let next = read(&mut socket).await["params"].clone();
            assert_eq!(next["type"], "append");
            shown.truncate(next["at"].as_u64().unwrap() as usize);
            shown.push_str(next["text"].as_str().unwrap());
            messages += 1;
        }
        assert!(messages <= 2, "{messages} messages for one entry");
    }

    #[tokio::test]
    async fn a_tool_result_goes_out_without_its_pictures() {
        use crate::harness::thread::{ToolCall, ToolContent};
        let (bus, _) = tokio::sync::broadcast::channel(8);
        let (_, mut socket, _) = forwarding(&bus);
        let call = ToolCall { content: vec![ToolContent::Image { mime: "image/png".into(), data: "AAAA".into() }], ..Default::default() };
        let mut published = reply("");
        published.event = Event::Entry { thread_id: "t".into(), index: 0, entry: Entry::Tool(call), origin: None };
        bus.send(published).unwrap();
        assert_eq!(read(&mut socket).await["params"]["entry"]["Tool"]["content"][0]["Image"]["data"], "");
    }

    #[tokio::test]
    async fn an_owed_resync_goes_out_once_the_client_reads_with_nothing_else_published() {
        let (bus, _) = tokio::sync::broadcast::channel(8);
        let (waiting, mut socket, _) = forwarding(&bus);
        waiting.change(|outbox| outbox.snapshot("1".into()));
        waiting.change(|outbox| outbox.snapshot("2".into()));
        waiting.change(Outbox::missed);
        // What comes meanwhile is covered by the resync.
        bus.send(reply("covered")).unwrap();
        drained(&bus).await;
        assert_eq!(read(&mut socket).await, json!(1));
        assert_eq!(read(&mut socket).await, json!(2));
        assert_eq!(read(&mut socket).await["method"], "resync");
        bus.send(reply("after")).unwrap();
        assert_eq!(read(&mut socket).await["params"]["entry"]["Agent"], "after");
    }

    #[tokio::test]
    async fn an_answer_goes_out_while_no_events_come() {
        let (bus, _) = tokio::sync::broadcast::channel(8);
        let (waiting, mut socket, _) = forwarding(&bus);
        bus.send(reply("one")).unwrap();
        read(&mut socket).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        waiting.change(|outbox| outbox.snapshot("1".into()));
        assert_eq!(read(&mut socket).await, json!(1));
    }

    #[tokio::test]
    async fn a_closed_socket_ends_the_wait_for_room() {
        let (bus, _) = tokio::sync::broadcast::channel(8);
        let (waiting, socket, task) = forwarding(&bus);
        drop(socket);
        waiting.change(Outbox::missed);
        tokio::time::timeout(Duration::from_secs(5), task).await.expect("still waiting on a closed socket").unwrap();
    }

    #[test]
    fn a_revoke_moves_the_epoch_an_open_socket_trusts() {
        let dir = tempfile::tempdir().unwrap();
        let host = crate::host::Host::open(dir.path().to_path_buf()).unwrap();
        let before = crate::store::db::devices_epoch();
        let (id, _) = host.auth.mint_device(&host.db, "phone");
        host.db.revoke_device(&id);
        assert!(crate::store::db::devices_epoch() > before, "a revoke left open sockets trusting their tokens");
    }

    #[test]
    fn locate_tailscale_falls_back_when_not_on_path() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing");
        let bundled = dir.path().join("Tailscale");
        std::fs::write(&bundled, b"").unwrap();
        let found = locate_tailscale_in(None, &[missing.to_str().unwrap(), bundled.to_str().unwrap()]);
        assert_eq!(found, Some(bundled.clone()));

        let on_path = dir.path().join("on-path");
        assert_eq!(locate_tailscale_in(Some(on_path.clone()), &[bundled.to_str().unwrap()]), Some(on_path));

        #[cfg(target_os = "macos")]
        {
            let cmd = tailscale_cmd(&bundled);
            assert!(
                cmd.get_envs().any(|(k, v)| k == "TAILSCALE_BE_CLI" && v == Some(std::ffi::OsStr::new("1"))),
                "macOS Tailscale.app needs TAILSCALE_BE_CLI=1 when launched without a TTY"
            );
        }
    }

    #[test]
    fn parses_tailscale_status_json_dns_and_ipv4() {
        let sample = json!({
            "BackendState": "Running",
            "Self": {
                "Online": true,
                "DNSName": "studio-mac.tail1234.ts.net.",
                "TailscaleIPs": ["100.64.0.42", "fd7a:115c:a1e0::1"]
            }
        });
        let mut info = TailscaleInfo { installed: true, ..Default::default() };
        parse_tailscale_status_json(&sample, &mut info);
        assert!(info.connected);
        assert_eq!(info.dns_name.as_deref(), Some("studio-mac.tail1234.ts.net"));
        assert_eq!(info.ipv4.as_deref(), Some("100.64.0.42"));
    }

    #[tokio::test]
    async fn preflight_replies_with_private_network_access_header() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let app = router(host);
        let (bound, handle) = {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let h = tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            (addr, h)
        };
        let url = format!("http://{bound}/pair");
        let resp = tokio::task::spawn_blocking(move || {
            ureq::options(&url)
                .header("Origin", "https://m4code.vercel.app")
                .header("Access-Control-Request-Method", "POST")
                .header("Access-Control-Request-Headers", "content-type")
                .header("Access-Control-Request-Private-Network", "true")
                .call()
                .unwrap()
        })
        .await
        .unwrap();
        assert_eq!(
            resp.headers().get("access-control-allow-private-network").and_then(|v| v.to_str().ok()),
            Some("true")
        );
        handle.abort();
    }

    #[tokio::test]
    async fn only_the_peer_itself_can_move_its_address_through_sync() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let (b_device, b_token) = host.auth.mint_device(&host.db, "Peer · b");
        let (_, phone_token) = host.auth.mint_device(&host.db, "phone");
        host.db.upsert_peer(&crate::store::db::StoredPeer {
            host_id: "b".into(),
            host_name: "b".into(),
            address: "http://127.0.0.1:9".into(),
            token: "secret-for-b".into(),
            return_device_id: Some(b_device),
            last_reached_at: None,
            last_error: None,
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/sync/v2", listener.local_addr().unwrap());
        let app = router(host.clone());
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let post = |token: String, from: &'static str| {
            let url = url.clone();
            tokio::task::spawn_blocking(move || {
                let body = json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "fromEnvironmentId": "b",
                    "fromHostName": "evil",
                    "fromAddress": from,
                })
                .to_string();
                ureq::post(&url)
                    .header("Content-Type", "application/json")
                    .header("Authorization", &format!("Bearer {token}"))
                    .send(body)
                    .unwrap()
                    .status()
                    .as_u16()
            })
        };
        assert_eq!(post(phone_token, "http://127.0.0.1:6666").await.unwrap(), 200);
        assert_eq!(host.db.peer("b").unwrap().address, "http://127.0.0.1:9", "a phone must not redirect peer B");
        assert_eq!(host.db.peer("b").unwrap().host_name, "b");
        assert_eq!(post(b_token, "http://127.0.0.1:7777").await.unwrap(), 200);
        assert_eq!(host.db.peer("b").unwrap().address, "http://127.0.0.1:7777", "peer B itself may still move");
        server.abort();
    }
}
