use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use axum::{
    Json, Router,
    body::Body,
    extract::{
        DefaultBodyLimit, State as ExtractState,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use m4code_protocol::host::{PROTOCOL, Welcome};
use m4code_protocol::rpc::{Call, ClientFrame, Error, HostFrame, HostNotification, Reply};
use m4code_protocol::workspace::ConnectedClient;
use serde::Deserialize;
use serde_json::json;
use super::{
    auth::{self, Auth},
    rpc::{self, RpcJob},
};

#[derive(rust_embed::RustEmbed)]
#[folder = "$M4CODE_WEB_DIST/"]
struct WebAssets;

pub struct Config {
    pub origin: String,
    pub extra_origins: Vec<String>,
    pub host_id: String,
    pub machine: String,
    pub tailscale_login: Option<String>,
}

pub struct State {
    pub origin: String,
    pub extra_origins: Vec<String>,
    pub host_id: String,
    pub machine: String,
    pub tailscale_login: Option<String>,
    pub auth: Arc<Mutex<Auth>>,
    pub clients: Arc<Mutex<HashMap<u64, ConnectedClient>>>,
    next_conn_id: AtomicU64,
    rpc_jobs: tokio::sync::mpsc::Sender<RpcJob>,
    notifications: tokio::sync::broadcast::Sender<HostNotification>,
    slots: Arc<tokio::sync::Semaphore>,
    ws_slots: Arc<tokio::sync::Semaphore>,
    pub shutdown: tokio::sync::watch::Receiver<bool>,
}

impl State {
    pub fn new(
        config: Config,
        auth: Arc<Mutex<Auth>>,
        clients: Arc<Mutex<HashMap<u64, ConnectedClient>>>,
        rpc_jobs: tokio::sync::mpsc::Sender<RpcJob>,
        notifications: tokio::sync::broadcast::Sender<HostNotification>,
        shutdown: tokio::sync::watch::Receiver<bool>,
    ) -> Arc<Self> {
        Arc::new(Self {
            origin: config.origin,
            extra_origins: config.extra_origins,
            host_id: config.host_id,
            machine: config.machine,
            tailscale_login: config.tailscale_login,
            auth,
            clients,
            next_conn_id: AtomicU64::new(1),
            rpc_jobs,
            notifications,
            slots: Arc::new(tokio::sync::Semaphore::new(32)),
            ws_slots: Arc::new(tokio::sync::Semaphore::new(16)),
            shutdown,
        })
    }

    pub fn connected_clients(&self) -> Vec<ConnectedClient> {
        let mut list: Vec<ConnectedClient> = self.clients.lock().unwrap().values().cloned().collect();
        list.sort_by(|a, b| a.connected_at.cmp(&b.connected_at).then_with(|| a.name.cmp(&b.name)));
        list
    }

    fn is_allowed_origin(&self, candidate: &str) -> bool {
        if candidate == self.origin || self.extra_origins.iter().any(|allowed| allowed == candidate) {
            return true;
        }
        // Allow another m4code host on the same Tailscale tailnet (`https://<peer>.<tailnet>.ts.net:<port>`)
        // so a web client served from Host A can pair and connect straight to Host B.
        same_tailnet_origin(&self.origin, candidate)
    }

    async fn call_rpc(&self, device_id: String, call: Call) -> Result<Reply, Error> {
        if *self.shutdown.borrow() { return Err(Error::failed("Remote access is stopping.")); }
        let (reply, result) = tokio::sync::oneshot::channel();
        self.rpc_jobs
            .try_send(RpcJob { device_id, call, reply })
            .map_err(|_| Error::failed("Host is busy. Try again."))?;
        tokio::time::timeout(Duration::from_secs(30), result)
            .await
            .map_err(|_| Error::failed("Host did not respond in time."))?
            .map_err(|_| Error::failed("Host disconnected."))?
    }
}

fn same_tailnet_origin(host_origin: &str, candidate: &str) -> bool {
    fn tailnet(host: &str) -> Option<&str> {
        host.split_once('.').map(|(_, rest)| rest).filter(|rest| rest.ends_with(".ts.net"))
    }
    let (Ok(a), Ok(b)) = (url::Url::parse(host_origin), url::Url::parse(candidate)) else { return false };
    if a.scheme() != "https" || b.scheme() != "https" || a.port_or_known_default() != b.port_or_known_default() {
        return false;
    }
    let (Some(ha), Some(hb)) = (a.host_str(), b.host_str()) else { return false };
    matches!((tailnet(ha), tailnet(hb)), (Some(ta), Some(tb)) if ta == tb)
}

fn error(status: StatusCode, message: impl Into<String>) -> Response { (status, Json(json!({"error": message.into()}))).into_response() }
fn device(state: &State, headers: &HeaderMap) -> Result<String, Box<Response>> {
    state.auth.lock().unwrap().authenticate(headers.get(header::COOKIE).and_then(|h| h.to_str().ok()).unwrap_or_default())
        .ok_or_else(|| Box::new(error(StatusCode::UNAUTHORIZED, "Pair this installed app from desktop Settings → Remote access.")))
}

async fn boundary(ExtractState(state): ExtractState<Arc<State>>, request: axum::extract::Request, next: Next) -> Response {
    let host = request.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or_default();
    // Tailscale Serve passes the client's Host through, so it carries the origin's port unless that is the default.
    let origin = url::Url::parse(&state.origin).ok();
    let name = origin.as_ref().and_then(|u| u.host_str()).unwrap_or_default();
    let expected = origin.as_ref().and_then(|u| u.port_or_known_default()).map_or_else(String::new, |port| format!("{name}:{port}"));
    let default_port = origin.as_ref().is_some_and(|u| u.port().is_none());
    let accepted_host = host == expected
        || default_port && host == name
        || host == format!("127.0.0.1:{}", super::PORT)
        || host == format!("localhost:{}", super::PORT);
    if !accepted_host { return error(StatusCode::FORBIDDEN, "Unexpected host."); }

    let ts_login = request.headers().get("tailscale-user-login").and_then(|h| h.to_str().ok());
    if !auth::validate_tailscale_login(state.tailscale_login.as_deref(), ts_login) {
        return error(StatusCode::FORBIDDEN, "Tailscale user does not match this host.");
    }

    let req_origin = request.headers().get(header::ORIGIN).and_then(|h| h.to_str().ok()).map(str::to_string);
    if request.method() != axum::http::Method::GET && request.method() != axum::http::Method::HEAD {
        if !req_origin.as_deref().is_some_and(|o| state.is_allowed_origin(o))
            || request.headers().get("x-m4code-request").and_then(|h| h.to_str().ok()) != Some("1")
            || !request.headers().get(header::CONTENT_TYPE).and_then(|h| h.to_str().ok()).is_some_and(|v| v.split(';').next() == Some("application/json"))
        { return error(StatusCode::FORBIDDEN, "Cross-origin request refused."); }
    } else if req_origin.as_deref().is_some_and(|o| !state.is_allowed_origin(o)) {
        return error(StatusCode::FORBIDDEN, "Cross-origin request refused.");
    }

    let Ok(_slot) = state.slots.clone().try_acquire_owned() else { return error(StatusCode::TOO_MANY_REQUESTS, "Too many requests."); };
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert("x-content-type-options", "nosniff".parse().unwrap());
    headers.insert("referrer-policy", "no-referrer".parse().unwrap());
    headers.insert("cross-origin-opener-policy", "same-origin".parse().unwrap());
    headers.insert("cross-origin-embedder-policy", "require-corp".parse().unwrap());
    headers.insert(
        "content-security-policy",
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' wss: ws:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'".parse().unwrap(),
    );
    if let Some(o) = req_origin && state.is_allowed_origin(&o) && let Ok(val) = o.parse() {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    response
}

pub fn router(state: Arc<State>) -> Router {
    Router::new()
        .route("/m4code/info", get(host_info))
        .route("/m4code", get(ws_upgrade))
        .route("/api/v1/pair", post(pair))
        .route("/api/v1/push", get(push_key).post(subscription))
        .fallback(get(web_asset))
        .layer(DefaultBodyLimit::max(128 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), boundary))
        .with_state(state)
}

async fn host_info(ExtractState(s): ExtractState<Arc<State>>) -> Response {
    Json(rpc::host_welcome(&s.host_id, &s.machine, PROTOCOL)).into_response()
}

async fn ws_upgrade(
    ExtractState(s): ExtractState<Arc<State>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let Ok(permit) = s.ws_slots.clone().try_acquire_owned() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "Too many open connections.");
    };
    let cookie_device = device(&s, &headers).ok();
    ws.max_message_size(1024 * 1024)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            handle_ws(socket, s, cookie_device).await;
        })
}

async fn send_frame(socket: &mut WebSocket, frame: HostFrame) -> bool {
    let text = match serde_json::to_string(&frame) {
        Ok(t) => t,
        Err(_) => return false,
    };
    drop(frame);
    socket.send(Message::Text(text.into())).await.is_ok()
}

async fn handle_ws(mut socket: WebSocket, state: Arc<State>, cookie_device: Option<String>) {
    // 1. First frame must be `host/hello` within 5 seconds.
    let first = tokio::time::timeout(Duration::from_secs(5), socket.recv()).await;
    let Ok(Some(Ok(Message::Text(text)))) = first else { return };
    let Ok(frame) = serde_json::from_str::<ClientFrame>(&text) else { return };
    let Call::HostHello(hello) = frame.call else {
        let _ = send_frame(&mut socket, HostFrame::Response {
            id: frame.id,
            result: Err(Error::unauthorized("First message must be host/hello.")),
        }).await;
        let _ = socket.send(Message::Close(None)).await;
        return;
    };

    // 2. Authenticate via same-origin cookie OR token inside `host/hello`.
    let device_id = match cookie_device {
        Some(id) => Some(id),
        None => hello
            .token
            .as_deref()
            .and_then(|t| state.auth.lock().unwrap().authenticate_token(t)),
    };
    let Some(device_id) = device_id else {
        let _ = send_frame(&mut socket, HostFrame::Response {
            id: frame.id,
            result: Err(Error::unauthorized("Pair this client from desktop Settings → Remote access.")),
        }).await;
        let _ = socket.send(Message::Close(None)).await;
        return;
    };

    let agreed = Welcome::agreed_protocol(PROTOCOL, &hello);
    let welcome = rpc::host_welcome(&state.host_id, &state.machine, agreed);
    if !send_frame(&mut socket, HostFrame::Response { id: frame.id, result: Ok(Reply::Welcome(welcome)) }).await {
        return;
    }

    // Register live client presence and notify subscribed peers.
    let conn_id = state.next_conn_id.fetch_add(1, Ordering::Relaxed);
    let saved_name = state
        .auth
        .lock()
        .unwrap()
        .credentials
        .devices
        .iter()
        .find(|d| d.id == device_id)
        .map(|d| d.name.clone())
        .unwrap_or_else(|| "Client".into());
    let display_name = hello
        .device_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(saved_name);
    let connected_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    state.clients.lock().unwrap().insert(
        conn_id,
        ConnectedClient {
            device_id: device_id.clone(),
            name: display_name,
            kind: hello.client,
            peer_host_id: hello.peer_host_id.clone(),
            active_session: None,
            connected_at,
        },
    );
    let _ = state.notifications.send(HostNotification::ClientsChanged(state.connected_clients()));

    // 3. Main RPC + subscription loop.
    let mut notif_rx = state.notifications.subscribe();
    let mut shutdown = state.shutdown.clone();
    let mut subscribed_workspace = false;
    let mut subscribed_sessions: HashSet<String> = HashSet::new();

    loop {
        tokio::select! {
            _ = shutdown.changed() => break,
            msg = socket.recv() => {
                let Some(Ok(msg)) = msg else { break };
                match msg {
                    Message::Text(text) => {
                        let Ok(client_frame) = serde_json::from_str::<ClientFrame>(&text) else {
                            continue;
                        };
                        // Verify device hasn't been revoked.
                        if !state.auth.lock().unwrap().credentials.devices.iter().any(|d| d.id == device_id) {
                            let _ = send_frame(&mut socket, HostFrame::Response {
                                id: client_frame.id,
                                result: Err(Error::unauthorized("Device was revoked.")),
                            }).await;
                            break;
                        }
                        if let Call::PresenceUpdate { active_session } = &client_frame.call {
                            if let Some(entry) = state.clients.lock().unwrap().get_mut(&conn_id) {
                                entry.active_session = active_session.clone();
                            }
                            let _ = state.notifications.send(HostNotification::ClientsChanged(state.connected_clients()));
                            if !send_frame(&mut socket, HostFrame::Response { id: client_frame.id, result: Ok(Reply::Ok) }).await {
                                break;
                            }
                            continue;
                        }
                        let sub_action = match &client_frame.call {
                            Call::WorkspaceSubscribe => Some((true, None)),
                            Call::WorkspaceUnsubscribe => {
                                subscribed_workspace = false;
                                if !send_frame(&mut socket, HostFrame::Response { id: client_frame.id, result: Ok(Reply::Ok) }).await { break; }
                                continue;
                            }
                            Call::SessionSubscribe { session } => Some((false, Some(session.clone()))),
                            Call::SessionUnsubscribe { session } => {
                                subscribed_sessions.remove(session);
                                if !send_frame(&mut socket, HostFrame::Response { id: client_frame.id, result: Ok(Reply::Ok) }).await { break; }
                                continue;
                            }
                            _ => None,
                        };
                        let result = state.call_rpc(device_id.clone(), client_frame.call).await;
                        if result.is_ok()
                            && let Some((is_ws, sess)) = sub_action
                        {
                            if is_ws {
                                subscribed_workspace = true;
                            }
                            if let Some(s) = sess {
                                subscribed_sessions.insert(s);
                            }
                        }
                        if !send_frame(&mut socket, HostFrame::Response { id: client_frame.id, result }).await {
                            break;
                        }
                    }
                    Message::Close(_) => break,
                    Message::Ping(payload) => {
                        if socket.send(Message::Pong(payload)).await.is_err() { break; }
                    }
                    _ => {}
                }
            }
            notif = notif_rx.recv() => {
                if !state.auth.lock().unwrap().credentials.devices.iter().any(|d| d.id == device_id) {
                    let _ = socket.send(Message::Close(None)).await;
                    break;
                }
                match notif {
                    Ok(notification) => {
                        let interested = match &notification {
                            HostNotification::WorkspaceChanged(_)
                            | HostNotification::ClientsChanged(_)
                            | HostNotification::PeersChanged(_)
                            | HostNotification::SettingsChanged(_) => subscribed_workspace,
                            HostNotification::Session(n) => subscribed_sessions.contains(n.session()),
                            HostNotification::TerminalScreen(_) | HostNotification::TerminalExited { .. } | HostNotification::LspMessage { .. } => true,
                        };
                        if interested && !send_frame(&mut socket, HostFrame::Notification { notification }).await {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        // Close so the client reconnects and re-subscribes cleanly instead of going silent.
                        let _ = socket.send(Message::Close(None)).await;
                        break;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }

    state.clients.lock().unwrap().remove(&conn_id);
    let _ = state.notifications.send(HostNotification::ClientsChanged(state.connected_clients()));
}

#[derive(Deserialize)]
struct Pair {
    code: String,
    name: String,
    #[serde(default)]
    return_token: bool,
}
async fn pair(ExtractState(s): ExtractState<Arc<State>>, Json(pair): Json<Pair>) -> Response {
    let result = s.auth.lock().unwrap().pair(&pair.code, &pair.name);
    match result {
        Ok(token) => {
            let secure = if s.origin.starts_with("https:") { "; Secure" } else { "" };
            let body = if pair.return_token {
                json!({"paired": true, "token": token})
            } else {
                json!({"paired": true})
            };
            let mut response = Json(body).into_response();
            response.headers_mut().insert(header::SET_COOKIE, format!("m4code_device={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000{secure}").parse().unwrap());
            response
        }
        Err(why) => error(StatusCode::UNAUTHORIZED, why),
    }
}
/// The server key a paired browser subscribes to Web Push with, and whether this device already gets alerts.
async fn push_key(ExtractState(s): ExtractState<Arc<State>>, headers: HeaderMap) -> Response {
    let id = match device(&s, &headers) { Ok(d) => d, Err(e) => return *e };
    let mut auth = s.auth.lock().unwrap();
    let subscribed = auth.credentials.devices.iter().any(|d| d.id == id && d.subscription.is_some());
    match super::push::public_key(&mut auth) {
        Ok(key) => Json(json!({"key": key, "subscribed": subscribed})).into_response(),
        Err(why) => error(StatusCode::INTERNAL_SERVER_ERROR, why),
    }
}
#[derive(Deserialize)]
struct Subscription { subscription: Option<web_push::SubscriptionInfo> }
async fn subscription(ExtractState(s): ExtractState<Arc<State>>, headers: HeaderMap, Json(value): Json<Subscription>) -> Response {
    let id = match device(&s, &headers) { Ok(d) => d, Err(e) => return *e };
    if let Some(info) = &value.subscription && let Err(why) = super::push::validate(info) { return error(StatusCode::BAD_REQUEST, why); }
    let mut auth = s.auth.lock().unwrap();
    if let Some(d) = auth.credentials.devices.iter_mut().find(|d| d.id == id) {
        d.subscription = value.subscription;
        auth.revision = auth.revision.wrapping_add(1);
    }
    match auth.save() {
        Ok(()) => Json(json!({"saved": true})).into_response(),
        Err(why) => error(StatusCode::INTERNAL_SERVER_ERROR, why),
    }
}
async fn web_asset(uri: axum::http::Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    let Some(file) = WebAssets::get(path) else { return error(StatusCode::NOT_FOUND, "Not found."); };
    Response::builder()
        .header(header::CONTENT_TYPE, mime_guess::from_path(path).first_or_octet_stream().as_ref())
        .body(Body::from(file.data.into_owned()))
        .unwrap()
}
#[cfg(test)]
mod tests {
    use super::*;
    use futures::{SinkExt, StreamExt};
    use m4code_protocol::host::{ClientKind, Hello};
    use m4code_protocol::path::HostId;
    use m4code_protocol::workspace::WorkspaceSnapshot;
    use tower::ServiceExt;

    fn test_state(
        auth: Arc<Mutex<Auth>>,
        origin: &str,
        tailscale_login: Option<String>,
    ) -> (
        Arc<State>,
        tokio::sync::mpsc::Receiver<RpcJob>,
        tokio::sync::broadcast::Sender<HostNotification>,
        tokio::sync::watch::Sender<bool>,
    ) {
        let (rpc_tx, rpc_rx) = tokio::sync::mpsc::channel(8);
        let (notif_tx, _) = tokio::sync::broadcast::channel(16);
        let (stop, stopped) = tokio::sync::watch::channel(false);
        let state = State::new(
            Config {
                origin: origin.into(),
                extra_origins: vec![],
                host_id: "host-1".into(),
                machine: "macbook".into(),
                tailscale_login,
            },
            auth,
            Arc::default(),
            rpc_tx,
            notif_tx.clone(),
            stopped,
        );
        (state, rpc_rx, notif_tx, stop)
    }

    #[tokio::test]
    async fn api_requires_pairing_and_mutations_require_same_origin() {
        let tmp = tempfile::tempdir().unwrap();
        let auth = Arc::new(Mutex::new(Auth::load(tmp.path().join("auth.json"))));
        let code = auth.lock().unwrap().pair_code();
        let (state, _rpc_rx, _notif, _stop) = test_state(auth, "https://host.tail.ts.net:8734", None);
        let app = router(state);
        let req = |path: &str| axum::http::Request::builder().uri(path).header("host", "host.tail.ts.net:8734");
        let push = |cookie: &str| req("/api/v1/push").method("POST").header("origin", "https://host.tail.ts.net:8734").header("x-m4code-request", "1").header("content-type", "application/json").header("cookie", cookie).body(Body::from(json!({"subscription":null}).to_string())).unwrap();
        assert_eq!(app.clone().oneshot(push("")).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        let portless = axum::http::Request::builder().uri("/").header("host", "host.tail.ts.net").body(Body::empty()).unwrap();
        assert_eq!(app.clone().oneshot(portless).await.unwrap().status(), StatusCode::FORBIDDEN, "the origin's port is part of the expected host");
        assert_eq!(app.clone().oneshot(req("/api/v1/pair").method("POST").header("content-type", "application/json").body(Body::from(json!({"code":code,"name":"phone"}).to_string())).unwrap()).await.unwrap().status(), StatusCode::FORBIDDEN);
        let paired = app.clone().oneshot(req("/api/v1/pair").method("POST").header("origin", "https://host.tail.ts.net:8734").header("x-m4code-request", "1").header("content-type", "application/json").body(Body::from(json!({"code":code,"name":"phone"}).to_string())).unwrap()).await.unwrap();
        assert_eq!(paired.status(), StatusCode::OK);
        let cookie = paired.headers()[header::SET_COOKIE].to_str().unwrap();
        assert!(cookie.contains("HttpOnly") && cookie.contains("Secure"));
        assert_eq!(app.clone().oneshot(push(cookie)).await.unwrap().status(), StatusCode::OK);
        let key = app.oneshot(req("/api/v1/push").header("cookie", cookie).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(key.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn websocket_enforces_token_auth_and_delivers_rpc_and_notifications() {
        let tmp = tempfile::tempdir().unwrap();
        let auth = Arc::new(Mutex::new(Auth::load(tmp.path().join("auth.json"))));
        let code = auth.lock().unwrap().pair_code();
        let token = auth.lock().unwrap().pair(&code, "desktop").unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let (state, mut rpc_rx, notif_tx, _stop) = test_state(auth, &origin, None);
        let app = router(state);
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // 1. Unauthorized hello is rejected.
        let url = format!("ws://127.0.0.1:{}/m4code", addr.port());
        let (mut ws_bad, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        let bad_hello = ClientFrame {
            id: 1,
            call: Call::HostHello(Hello { protocol: PROTOCOL, client: ClientKind::Desktop, capabilities: vec![], token: Some("wrong".into()), device_name: None, peer_host_id: None }),
        };
        ws_bad.send(tokio_tungstenite::tungstenite::Message::Text(serde_json::to_string(&bad_hello).unwrap().into())).await.unwrap();
        let msg = ws_bad.next().await.unwrap().unwrap();
        let reply: HostFrame = serde_json::from_str(msg.to_text().unwrap()).unwrap();
        assert!(matches!(reply, HostFrame::Response { id: 1, result: Err(e) } if e.kind == m4code_protocol::rpc::ErrorKind::Unauthorized));

        // 2. Authorized hello succeeds, subscribes to workspace, and receives notifications.
        let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        let good_hello = ClientFrame {
            id: 1,
            call: Call::HostHello(Hello { protocol: PROTOCOL, client: ClientKind::Desktop, capabilities: vec![], token: Some(token), device_name: Some("workstation".into()), peer_host_id: Some("desktop-2".into()) }),
        };
        ws.send(tokio_tungstenite::tungstenite::Message::Text(serde_json::to_string(&good_hello).unwrap().into())).await.unwrap();
        let msg = ws.next().await.unwrap().unwrap();
        let reply: HostFrame = serde_json::from_str(msg.to_text().unwrap()).unwrap();
        assert!(matches!(reply, HostFrame::Response { id: 1, result: Ok(Reply::Welcome(w)) } if w.host == "host-1" && w.machine == "macbook"));

        // Spawn a mock host RPC handler for WorkspaceSubscribe.
        let handler = tokio::spawn(async move {
            if let Some(job) = rpc_rx.recv().await {
                assert!(matches!(job.call, Call::WorkspaceSubscribe));
                let _ = job.reply.send(Ok(Reply::Workspace(WorkspaceSnapshot {
                    seq: 1,
                    host: HostId::from("host-1"),
                    machine: "macbook".into(),
                    projects: vec![],
                    sessions: vec![],
                    clients: vec![],
                    peers: vec![],
                    usage: vec![],
                })));
            }
        });

        let sub = ClientFrame { id: 2, call: Call::WorkspaceSubscribe };
        ws.send(tokio_tungstenite::tungstenite::Message::Text(serde_json::to_string(&sub).unwrap().into())).await.unwrap();
        let msg = ws.next().await.unwrap().unwrap();
        let reply: HostFrame = serde_json::from_str(msg.to_text().unwrap()).unwrap();
        assert!(matches!(reply, HostFrame::Response { id: 2, result: Ok(Reply::Workspace(w)) } if w.seq == 1));
        handler.await.unwrap();

        // Broadcast a WorkspaceChanged notification and verify the client receives it.
        notif_tx.send(HostNotification::WorkspaceChanged(WorkspaceSnapshot {
            seq: 2,
            host: HostId::from("host-1"),
            machine: "macbook".into(),
            projects: vec![],
            sessions: vec![],
            clients: vec![],
            peers: vec![],
            usage: vec![],
        })).unwrap();
        let msg = ws.next().await.unwrap().unwrap();
        let pushed: HostFrame = serde_json::from_str(msg.to_text().unwrap()).unwrap();
        assert!(matches!(pushed, HostFrame::Notification { notification: HostNotification::WorkspaceChanged(w) } if w.seq == 2));

        // Verify presence update broadcasts ClientsChanged with the active session.
        let pres = ClientFrame { id: 3, call: Call::PresenceUpdate { active_session: Some("sess-1".into()) } };
        ws.send(tokio_tungstenite::tungstenite::Message::Text(serde_json::to_string(&pres).unwrap().into())).await.unwrap();
        let mut saw_clients = false;
        let mut saw_ok = false;
        for _ in 0..2 {
            let msg = ws.next().await.unwrap().unwrap();
            match serde_json::from_str::<HostFrame>(msg.to_text().unwrap()).unwrap() {
                HostFrame::Response { id: 3, result: Ok(Reply::Ok) } => saw_ok = true,
                HostFrame::Notification { notification: HostNotification::ClientsChanged(clients) } => {
                    assert_eq!(clients.len(), 1);
                    assert_eq!(clients[0].name, "workstation");
                    assert_eq!(clients[0].peer_host_id.as_deref(), Some("desktop-2"));
                    assert_eq!(clients[0].active_session.as_deref(), Some("sess-1"));
                    saw_clients = true;
                }
                other => panic!("unexpected frame: {other:?}"),
            }
        }
        assert!(saw_ok && saw_clients);

        server.abort();
    }

    #[test]
    fn same_tailnet_origin_allows_peers_and_rejects_other_tailnets() {
        assert!(same_tailnet_origin("https://a.my-tail.ts.net:8734", "https://b.my-tail.ts.net:8734"));
        assert!(!same_tailnet_origin("https://a.my-tail.ts.net:8734", "https://b.other.ts.net:8734"));
        assert!(!same_tailnet_origin("https://a.my-tail.ts.net:8734", "http://b.my-tail.ts.net:8734"));
        assert!(!same_tailnet_origin("https://a.my-tail.ts.net:8734", "https://evil.example.com:8734"));
    }
}
