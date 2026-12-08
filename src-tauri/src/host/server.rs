//! HTTP and WebSocket transport. Binds loopback by default; any other address needs `--allow-bind`, because a port
//! opened by accident is the one mistake this app cannot take back (issue §5).

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path as UrlPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::mpsc::error::TrySendError;

use super::Host;
use super::auth::Identity;
use super::rpc::{self, Client};
use super::terminals;
use crate::protocol::RpcError;

/// The built web client, embedded so the host serves the same build the window loads.
#[derive(rust_embed::Embed)]
#[folder = "$CARGO_MANIFEST_DIR/../dist"]
#[allow_missing = true]
struct Assets;

/// One CSP for both origins: the window's and a browser's. Agent output never runs scripts.
pub const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss: http://127.0.0.1:* ipc: http://ipc.localhost; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'none'";

const MAX_FRAME: usize = 8 * 1024 * 1024;
const MAX_UPLOAD: usize = 50 * 1024 * 1024;

/// Messages that may wait for one socket. Past this the client is told to resync rather than the queue growing: a
/// client that stops reading must cost the host nothing.
const OUT_QUEUE: usize = 1024;

/// How long a reply or an event may wait for a socket that is not reading it.
const SEND_TIMEOUT: Duration = Duration::from_secs(30);

/// How often a paired device is checked again, so a revoked one loses a socket that went quiet before its next call.
const REVALIDATE: Duration = Duration::from_secs(30);

pub struct Bound {
    pub addr: SocketAddr,
}

pub async fn serve(host: Arc<Host>, addr: SocketAddr, allow_any_bind: bool) -> Result<(Bound, tokio::task::JoinHandle<()>), String> {
    if !allow_any_bind && !is_safe_bind(&addr) {
        return Err(format!("Refusing to listen on {addr}: only loopback and Tailscale (100.64.0.0/10) addresses are allowed without --allow-bind."));
    }
    let listener = tokio::net::TcpListener::bind(addr).await.map_err(|e| format!("Could not listen on {addr}: {e}"))?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    let app = router(host);
    let task = tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await {
            tracing::error!("server stopped: {error}");
        }
    });
    Ok((Bound { addr }, task))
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
        // The body limit is raised here and nowhere else: axum's 2 MB default would refuse an upload before `upload`
        // ever sees it, and only attachments are that large.
        .route("/attachments", post(upload).layer(DefaultBodyLimit::max(MAX_UPLOAD)))
        .route("/attachments/{id}", get(download))
        .route("/pair", post(pair))
        .fallback(get(asset))
        // The window uploads and fetches attachments from its own origin, so those requests are cross-origin. The
        // origin list is explicit, so allowing the cookie with it cannot widen who may talk to the host.
        .layer(
            tower_http::cors::CorsLayer::new()
                .allow_origin(WINDOW_ORIGINS.map(HeaderValue::from_static))
                .allow_methods([axum::http::Method::GET, axum::http::Method::POST])
                .allow_credentials(true)
                .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE, axum::http::HeaderName::from_static("x-file-name")]),
        )
        .with_state(host)
}

async fn descriptor(State(host): State<Arc<Host>>) -> impl IntoResponse {
    axum::Json(host.descriptor())
}

#[derive(Deserialize)]
struct TokenQuery {
    token: Option<String>,
}

/// The desktop window's origins (and the Vite dev server's), which reach the host cross-origin.
const WINDOW_ORIGINS: [&str; 5] = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", "http://localhost:1420", "http://127.0.0.1:1420"];

/// The caller, from `?token=`, a bearer header or the cookie, with the token it presented so a socket can check again
/// that its device is still paired. The Origin must be absent (a native client), the host's own, or one of the
/// window's.
fn identify(host: &Host, headers: &HeaderMap, query: Option<&str>) -> Result<(Identity, String), (StatusCode, &'static str)> {
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|o| o.to_str().ok()) {
        let own = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
        let same = origin.split("://").nth(1) == Some(own);
        if !same && !WINDOW_ORIGINS.contains(&origin) {
            return Err((StatusCode::FORBIDDEN, "That origin may not connect to this host."));
        }
    }
    let token = query.map(String::from)
        .or_else(|| headers.get(header::AUTHORIZATION).and_then(|h| h.to_str().ok()).and_then(|h| h.strip_prefix("Bearer ")).map(String::from))
        .or_else(|| cookie(headers, "m4code_token"));
    let Some(token) = token else { return Err((StatusCode::UNAUTHORIZED, "Pair this device first.")) };
    let identity = host.auth.check(&host.db, &token).ok_or((StatusCode::UNAUTHORIZED, "This device is not paired, or its pairing was revoked."))?;
    Ok((identity, token))
}

fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('=')).find(|(k, _)| *k == name).map(|(_, v)| v.to_string())
}

async fn websocket(State(host): State<Arc<Host>>, headers: HeaderMap, Query(query): Query<TokenQuery>, upgrade: WebSocketUpgrade) -> Response {
    let (identity, token) = match identify(&host, &headers, query.token.as_deref()) {
        Ok(pair) => pair,
        Err((status, why)) => return (status, why).into_response(),
    };
    upgrade.max_message_size(MAX_FRAME).on_upgrade(move |socket| connection(host, socket, identity, token))
}

/// One socket, from upgrade to close. Its id names it for terminals, and it ends when the device's token stops
/// being valid or the client goes away.
async fn connection(host: Arc<Host>, socket: WebSocket, identity: Identity, token: String) {
    let (mut sink, mut stream) = socket.split();
    let (out_tx, mut out_rx) = tokio::sync::mpsc::channel::<String>(OUT_QUEUE);
    let writer = tokio::spawn(async move {
        while let Some(text) = out_rx.recv().await {
            if sink.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });
    let connection = uuid::Uuid::now_v7().to_string();
    let scopes = identity.scopes.clone();
    let client = Arc::new(tokio::sync::Mutex::new(Client { identity, subscriptions: Default::default() }));
    let mut events = host.subscribe();
    let forward = {
        let client = client.clone();
        let out = out_tx.clone();
        let host = host.clone();
        let connection = connection.clone();
        tokio::spawn(async move {
            loop {
                let published = match events.recv().await {
                    Ok(published) => published,
                    // A client that fell behind reloads everything rather than missing events.
                    Err(RecvError::Lagged(_)) => {
                        let _ = out.try_send(resync());
                        continue;
                    }
                    Err(RecvError::Closed) => break,
                };
                if let Some(thread) = &published.thread
                    && !client.lock().await.subscriptions.contains(thread)
                {
                    continue;
                }
                // A terminal's bytes belong to the socket that opened it.
                if !host.terminals.visible_to(&published.event, &connection) {
                    continue;
                }
                let message = json!({"jsonrpc": "2.0", "method": "event", "params": published.event}).to_string();
                match out.try_send(message) {
                    Ok(()) => {}
                    // The socket is not reading: dropping the backlog and asking it to reload costs less memory than
                    // queueing a slow client's events, which this loop cannot bound otherwise.
                    Err(TrySendError::Full(_)) => {
                        let _ = out.try_send(resync());
                    }
                    Err(TrySendError::Closed(_)) => break,
                }
            }
        })
    };
    let mut revalidate = tokio::time::interval(REVALIDATE);
    revalidate.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    revalidate.tick().await;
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
        if host.auth.check(&host.db, &token).is_none() {
            break;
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
        let caller = terminals::Caller { connection: connection.clone(), scopes: scopes.clone() };
        // Each call runs on its own task so a slow one (a git push) never holds up the socket.
        tokio::spawn(terminals::as_caller(caller, async move {
            let result = {
                let mut client = client.lock().await;
                // Subscriptions change the client; everything else only reads it, so release it before long work.
                if method.starts_with("threads.get") || method.starts_with("threads.unsubscribe") || method == "host.hello" {
                    rpc::dispatch(&host, &mut client, &method, params).await
                } else {
                    let mut snapshot = Client { identity: client.identity.clone(), subscriptions: Default::default() };
                    drop(client);
                    rpc::dispatch(&host, &mut snapshot, &method, params).await
                }
            };
            let reply = match result {
                Ok(value) => json!({"jsonrpc": "2.0", "id": id, "result": value}),
                Err(RpcError { code, message }) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": code.rpc_code(), "message": message, "data": {"code": code}}}),
            };
            send(&out, reply.to_string()).await;
        }));
    }
    forward.abort();
    // Its terminals belong to this socket: close them so no PTY outlives the connection that drove it.
    terminals::close_of(&host, &connection).await;
    drop(out_tx);
    let _ = writer.await;
}

fn resync() -> String {
    json!({"jsonrpc": "2.0", "method": "resync", "params": {}}).to_string()
}

/// Send one message, giving up on a socket that has not taken it in time: a hung writer must not pin a task forever.
async fn send(out: &tokio::sync::mpsc::Sender<String>, text: String) {
    if tokio::time::timeout(SEND_TIMEOUT, out.send(text)).await.is_err() {
        tracing::debug!("a client did not take its message in time");
    }
}

async fn upload(State(host): State<Arc<Host>>, headers: HeaderMap, body: Bytes) -> Response {
    if let Err((status, why)) = identify(&host, &headers, None) {
        return (status, why).into_response();
    }
    if body.len() > MAX_UPLOAD {
        return (StatusCode::PAYLOAD_TOO_LARGE, "Attachments are limited to 50 MB.").into_response();
    }
    use sha2::{Digest, Sha256};
    let sha: String = Sha256::digest(&body).iter().map(|b| format!("{b:02x}")).collect();
    let path = host.blob_path(&sha);
    if !path.exists() && let Err(error) = std::fs::write(&path, &body) {
        return (StatusCode::INTERNAL_SERVER_ERROR, format!("Could not store the file: {error}")).into_response();
    }
    let name = headers.get("x-file-name").and_then(|v| v.to_str().ok()).map(percent_decode).unwrap_or_else(|| "file".into());
    let mime = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("application/octet-stream").to_string();
    let id = uuid::Uuid::now_v7().to_string();
    host.db.add_attachment(&id, &sha, &name, &mime, body.len() as u64);
    axum::Json(crate::protocol::Attachment { id, name, mime, bytes: body.len() as u64 }).into_response()
}

fn percent_decode(text: &str) -> String {
    url::form_urlencoded::parse(format!("n={text}").as_bytes()).next().map(|(_, v)| v.into_owned()).unwrap_or_else(|| text.into())
}

async fn download(State(host): State<Arc<Host>>, headers: HeaderMap, Query(query): Query<TokenQuery>, UrlPath(id): UrlPath<String>) -> Response {
    if let Err((status, why)) = identify(&host, &headers, query.token.as_deref()) {
        return (status, why).into_response();
    }
    let found = host.db.lock().query_row("SELECT sha256, mime FROM attachments WHERE id = ?1", [&id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).ok();
    let Some((sha, mime)) = found else { return (StatusCode::NOT_FOUND, "No such attachment.").into_response() };
    match std::fs::read(host.blob_path(&sha)) {
        Ok(bytes) => ([(header::CONTENT_TYPE, mime)], bytes).into_response(),
        Err(_) => (StatusCode::GONE, "That attachment expired.").into_response(),
    }
}

#[derive(Deserialize)]
struct PairBody {
    code: String,
    name: String,
}

/// Redeem a pairing code. Unauthenticated by design; the code is the credential. Sets the cookie a browser keeps.
async fn pair(State(host): State<Arc<Host>>, axum::Json(body): axum::Json<PairBody>) -> Response {
    match host.auth.redeem(&host.db, &body.code, &body.name) {
        Ok(token) => {
            let cookie = format!("m4code_token={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000");
            let mut response = axum::Json(json!({"token": token})).into_response();
            if let Ok(value) = HeaderValue::from_str(&cookie) {
                response.headers_mut().insert(header::SET_COOKIE, value);
            }
            response
        }
        Err(why) => (StatusCode::FORBIDDEN, axum::Json(json!({"error": why}))).into_response(),
    }
}

async fn asset(State(host): State<Arc<Host>>, Query(query): Query<TokenQuery>, uri: axum::http::Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    let (file, served) = match Assets::get(path) {
        Some(file) => (file, path),
        None => match Assets::get("index.html") {
            Some(file) => (file, "index.html"),
            None => return (StatusCode::NOT_FOUND, "The web client was not built into this host. Run `bun run build` and rebuild.").into_response(),
        },
    };
    let mime = mime_guess::from_path(served).first_or_octet_stream();
    let mut response = Response::new(Body::from(file.data.into_owned()));
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_str(mime.as_ref()).unwrap_or(HeaderValue::from_static("application/octet-stream")));
    headers.insert("content-security-policy", HeaderValue::from_static(CSP));
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    if served.starts_with("assets/") {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"));
    }
    // `/?token=` once: trade it for the cookie, so the token leaves the URL bar and history.
    if let Some(token) = query.token
        && host.auth.check(&host.db, &token).is_some()
        && let Ok(value) = HeaderValue::from_str(&format!("m4code_token={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000"))
    {
        headers.insert(header::SET_COOKIE, value);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_loopback_and_tailnet_binds_are_safe() {
        assert!(is_safe_bind(&"127.0.0.1:1".parse().unwrap()));
        assert!(is_safe_bind(&"[::1]:1".parse().unwrap()));
        assert!(is_safe_bind(&"100.100.1.2:1".parse().unwrap()));
        assert!(!is_safe_bind(&"0.0.0.0:1".parse().unwrap()));
        assert!(!is_safe_bind(&"192.168.1.2:1".parse().unwrap()));
        assert!(!is_safe_bind(&"100.200.1.2:1".parse().unwrap()));
    }
}
