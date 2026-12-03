use std::{convert::Infallible, sync::{Arc, Mutex}, time::Duration};
use axum::{Json, Router, body::Body, extract::{DefaultBodyLimit, Path, Query, State as ExtractState}, http::{HeaderMap, StatusCode, header}, middleware::{self, Next}, response::{IntoResponse, Response, Sse, sse::{Event, KeepAlive}}, routing::{get, post}};
use serde::Deserialize;
use serde_json::json;
use super::{auth::Auth, protocol::{self, Job, Mutation, Request}};

#[derive(rust_embed::RustEmbed)]
#[folder = "mobile/dist/"]
struct Assets;

pub struct State {
    pub origin: String,
    pub epoch: String,
    pub auth: Arc<Mutex<Auth>>,
    jobs: tokio::sync::mpsc::Sender<Job>,
    slots: Arc<tokio::sync::Semaphore>,
    streams: Mutex<std::collections::HashMap<String, usize>>,
    theme: String,
    pub shutdown: tokio::sync::watch::Receiver<bool>,
}
impl State {
    pub fn new(origin: String, epoch: String, auth: Arc<Mutex<Auth>>, jobs: tokio::sync::mpsc::Sender<Job>, theme: String, shutdown: tokio::sync::watch::Receiver<bool>) -> Arc<Self> {
        Arc::new(Self { origin, epoch, auth, jobs, slots: Arc::new(tokio::sync::Semaphore::new(32)), streams: Mutex::default(), theme, shutdown })
    }
    async fn call(&self, request: Request) -> protocol::Reply {
        if *self.shutdown.borrow() { return Err("Remote access is stopping.".into()); }
        let (reply, result) = tokio::sync::oneshot::channel();
        self.jobs.try_send(Job { request, reply }).map_err(|_| "Host is busy. Try again.".to_string())?;
        tokio::time::timeout(Duration::from_secs(10), result).await.map_err(|_| "Host did not respond. Reconnect before retrying.".to_string())?.map_err(|_| "Host disconnected.".to_string())?
    }
}
/// Counts a device's open event streams, so one phone cannot hold every shared slot.
struct DeviceStream { state: Arc<State>, device: String }
impl DeviceStream {
    fn open(state: &Arc<State>, device: &str) -> Option<Self> {
        let mut streams = state.streams.lock().unwrap_or_else(|e| e.into_inner());
        let count = streams.entry(device.to_string()).or_default();
        if *count >= 4 { return None; }
        *count += 1;
        Some(Self { state: state.clone(), device: device.to_string() })
    }
}
impl Drop for DeviceStream {
    fn drop(&mut self) {
        let mut streams = self.state.streams.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = streams.get_mut(&self.device) { *count -= 1; if *count == 0 { streams.remove(&self.device); } }
    }
}
fn error(status: StatusCode, message: impl Into<String>) -> Response { (status, Json(json!({"error": message.into()}))).into_response() }
fn reply(result: protocol::Reply) -> Response {
    match result { Ok(value) => Json(value).into_response(), Err(why) => error(StatusCode::CONFLICT, why) }
}
fn device(state: &State, headers: &HeaderMap) -> Result<String, Box<Response>> {
    state.auth.lock().unwrap().authenticate(headers.get(header::COOKIE).and_then(|h| h.to_str().ok()).unwrap_or_default())
        .ok_or_else(|| Box::new(error(StatusCode::UNAUTHORIZED, "Pair this installed app from desktop Settings → Remote access.")))
}

async fn boundary(ExtractState(state): ExtractState<Arc<State>>, request: axum::extract::Request, next: Next) -> Response {
    let host = request.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or_default();
    // Tailscale Serve passes the phone's Host through, so it carries the origin's port unless that is the default.
    let origin = url::Url::parse(&state.origin).ok();
    let name = origin.as_ref().and_then(|u| u.host_str()).unwrap_or_default();
    let expected = origin.as_ref().and_then(|u| u.port_or_known_default()).map_or_else(String::new, |port| format!("{name}:{port}"));
    let default_port = origin.as_ref().is_some_and(|u| u.port().is_none());
    let accepted_host = host == expected || default_port && host == name || host == format!("127.0.0.1:{}", super::PORT) || host == format!("localhost:{}", super::PORT);
    if !accepted_host { return error(StatusCode::FORBIDDEN, "Unexpected host."); }
    if request.method() != axum::http::Method::GET && request.method() != axum::http::Method::HEAD {
        if request.headers().get(header::ORIGIN).and_then(|h| h.to_str().ok()) != Some(state.origin.as_str())
            || request.headers().get("x-m4code-request").and_then(|h| h.to_str().ok()) != Some("1")
            || !request.headers().get(header::CONTENT_TYPE).and_then(|h| h.to_str().ok()).is_some_and(|v| v.split(';').next() == Some("application/json"))
        { return error(StatusCode::FORBIDDEN, "Cross-origin request refused."); }
    } else if request.headers().get(header::ORIGIN).and_then(|h| h.to_str().ok()).is_some_and(|o| o != state.origin) {
        return error(StatusCode::FORBIDDEN, "Cross-origin request refused.");
    }
    let Ok(_slot) = state.slots.clone().try_acquire_owned() else { return error(StatusCode::TOO_MANY_REQUESTS, "Too many requests."); };
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert("x-content-type-options", "nosniff".parse().unwrap());
    headers.insert("referrer-policy", "no-referrer".parse().unwrap());
    headers.insert("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'".parse().unwrap());
    response
}

pub fn router(state: Arc<State>) -> Router {
    Router::new()
        .route("/api/v1/info", get(info))
        .route("/api/v1/pair", post(pair))
        .route("/api/v1/logout", post(logout))
        .route("/api/v1/sessions", get(sessions))
        .route("/api/v1/sessions/{id}", get(session))
        .route("/api/v1/sessions/{id}/worktrees", get(worktrees))
        .route("/api/v1/sessions/{id}/entries/{index}", get(entry))
        .route("/api/v1/commands", post(command))
        .route("/api/v1/operations/{id}", get(operation))
        .route("/api/v1/events", get(events))
        .route("/api/v1/push", post(subscription))
        .route("/theme.css", get(theme))
        .route("/logos/{file}", get(logo))
        .fallback(get(asset))
        .layer(DefaultBodyLimit::max(128 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), boundary))
        .with_state(state)
}
async fn info(ExtractState(s): ExtractState<Arc<State>>, headers: HeaderMap) -> Response {
    let paired = device(&s, &headers).is_ok();
    let key = if paired { super::push::public_key(&mut s.auth.lock().unwrap()).ok() } else { None };
    Json(json!({"version": protocol::VERSION, "epoch":s.epoch, "paired":paired, "push_key":key})).into_response()
}
#[derive(Deserialize)]
struct Pair { code: String, name: String }
async fn pair(ExtractState(s): ExtractState<Arc<State>>, Json(pair): Json<Pair>) -> Response {
    let result = s.auth.lock().unwrap().pair(&pair.code, &pair.name);
    match result {
        Ok(token) => {
            let secure = if s.origin.starts_with("https:") { "; Secure" } else { "" };
            let mut response = Json(json!({"paired":true})).into_response();
            response.headers_mut().insert(header::SET_COOKIE, format!("m4code_device={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000{secure}").parse().unwrap());
            response
        }
        Err(why) => error(StatusCode::UNAUTHORIZED, why),
    }
}
async fn logout(ExtractState(s): ExtractState<Arc<State>>, headers: HeaderMap) -> Response {
    let id = match device(&s, &headers) { Ok(id) => id, Err(e) => return *e };
    if let Err(why) = s.auth.lock().unwrap().revoke(&id) { return error(StatusCode::INTERNAL_SERVER_ERROR, why); }
    let mut response = Json(json!({"paired":false})).into_response();
    response.headers_mut().insert(header::SET_COOKIE, "m4code_device=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0".parse().unwrap());
    response
}
async fn sessions(ExtractState(s): ExtractState<Arc<State>>, headers: HeaderMap) -> Response {
    if let Err(e) = device(&s, &headers) { return *e; }
    reply(s.call(Request::Read(protocol::Query::Sessions)).await)
}
#[derive(Default, Deserialize)]
struct Page { before: Option<usize>, generation: Option<String> }
async fn session(ExtractState(s): ExtractState<Arc<State>>, headers: HeaderMap, Path(id): Path<String>, Query(page): Query<Page>) -> Response {
    if let Err(e) = device(&s, &headers) { return *e; }
    reply(s.call(Request::Read(protocol::Query::Session { id, before: page.before })).await)
}
async fn worktrees(ExtractState(s): ExtractState<Arc<State>>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    if let Err(e) = device(&s, &headers) { return *e; }
    reply(s.call(Request::Read(protocol::Query::Worktrees { id })).await)
}
async fn entry(ExtractState(s): ExtractState<Arc<State>>, headers: HeaderMap, Path((id, index)): Path<(String, usize)>, Query(page): Query<Page>) -> Response {
    if let Err(e) = device(&s, &headers) { return *e; }
    reply(s.call(Request::Read(protocol::Query::Entry { id, index, generation: page.generation.unwrap_or_default() })).await)
}
async fn command(ExtractState(s): ExtractState<Arc<State>>, headers: HeaderMap, Json(mutation): Json<Mutation>) -> Response {
    let device = match device(&s, &headers) { Ok(d) => d, Err(e) => return *e };
    if mutation.epoch != s.epoch { return error(StatusCode::CONFLICT, "Host restarted. Refresh before taking an action."); }
    reply(s.call(Request::Mutate { device, mutation }).await)
}
async fn operation(ExtractState(s): ExtractState<Arc<State>>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    let device = match device(&s, &headers) { Ok(d) => d, Err(e) => return *e };
    reply(s.call(Request::Operation { device, id }).await)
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
    reply(auth.save().map(|()| json!({"saved":true})))
}
#[derive(Deserialize)]
struct Stream { session_id: Option<String> }
async fn events(ExtractState(s): ExtractState<Arc<State>>, headers: HeaderMap, Query(query): Query<Stream>) -> Response {
    let id = match device(&s, &headers) { Ok(d) => d, Err(e) => return *e };
    // These permits live with the response body, rather than only with its HTTP handler.
    let Some(owner) = DeviceStream::open(&s, &id) else { return error(StatusCode::TOO_MANY_REQUESTS, "Too many streams from this device."); };
    let Ok(slot) = s.slots.clone().try_acquire_owned() else { return error(StatusCode::TOO_MANY_REQUESTS, "Too many streams."); };
    let slot = (slot, owner);
    let shutdown = s.shutdown.clone();
    let stream = futures::stream::unfold((s, id, query.session_id, String::new(), 0_u64, slot, shutdown), |(s, device, selected, before, seq, slot, mut shutdown)| async move {
        tokio::select! {
            _ = shutdown.changed() => return None,
            () = tokio::time::sleep(Duration::from_millis(500)) => {}
        }
        // A dropped phone connection behind Tailscale may never fail a write; end every stream after 10 minutes and let the browser reconnect.
        if seq >= 1200 { return None; }
        if *shutdown.borrow() || !s.auth.lock().unwrap().credentials.devices.iter().any(|d| d.id == device) { return None; }
        let request = selected.as_ref().map_or(protocol::Query::Sessions, |id| protocol::Query::Session { id: id.clone(), before: None });
        let value = match s.call(Request::Read(request)).await { Ok(v) => v, Err(why) => json!({"error":why}) };
        let text = serde_json::to_string(&value).unwrap_or_default();
        let next = seq + 1;
        let event = if text == before { Event::default().event("heartbeat").data("{}") } else { Event::default().event("snapshot").id(format!("{}:{next}", s.epoch)).data(text.clone()) };
        Some((Ok::<_, Infallible>(event), (s, device, selected, text, next, slot, shutdown)))
    });
    // Each event is a complete bounded snapshot. Reconnect always sends current state, so no delta can be missed.
    let mut response = Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))).into_response();
    response.headers_mut().insert("x-accel-buffering", "no".parse().unwrap());
    response
}
async fn theme(ExtractState(s): ExtractState<Arc<State>>) -> Response { ([(header::CONTENT_TYPE, "text/css")], s.theme.clone()).into_response() }
/// The desktop's provider logos, so both apps show the same marks.
async fn logo(Path(file): Path<String>) -> Response {
    let Some(logo) = crate::panels::logos::ALL.iter().find(|l| l.path.strip_prefix("logos/") == Some(file.as_str())) else { return error(StatusCode::NOT_FOUND, "Not found."); };
    ([(header::CONTENT_TYPE, "image/svg+xml")], logo.svg).into_response()
}
async fn asset(uri: axum::http::Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    let Some(file) = Assets::get(path) else { return error(StatusCode::NOT_FOUND, "Not found."); };
    Response::builder().header(header::CONTENT_TYPE, mime_guess::from_path(path).first_or_octet_stream().as_ref()).body(Body::from(file.data.into_owned())).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;
    #[tokio::test]
    async fn api_requires_pairing_and_mutations_require_same_origin() {
        let tmp = tempfile::tempdir().unwrap();
        let auth = Arc::new(Mutex::new(Auth::load(tmp.path().join("auth.json"))));
        let code = auth.lock().unwrap().pair_code();
        let (jobs, _queue) = tokio::sync::mpsc::channel(1);
        let (_stop, stopped) = tokio::sync::watch::channel(false);
        let app = router(State::new("https://host.tail.ts.net:8734".into(), "epoch".into(), auth, jobs, String::new(), stopped));
        let req = |path: &str| axum::http::Request::builder().uri(path).header("host", "host.tail.ts.net:8734");
        assert_eq!(app.clone().oneshot(req("/api/v1/sessions").body(Body::empty()).unwrap()).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        let portless = axum::http::Request::builder().uri("/api/v1/info").header("host", "host.tail.ts.net").body(Body::empty()).unwrap();
        assert_eq!(app.clone().oneshot(portless).await.unwrap().status(), StatusCode::FORBIDDEN, "the origin's port is part of the expected host");
        assert_eq!(app.clone().oneshot(req("/api/v1/pair").method("POST").header("content-type", "application/json").body(Body::from(json!({"code":code,"name":"phone"}).to_string())).unwrap()).await.unwrap().status(), StatusCode::FORBIDDEN);
        let paired = app.clone().oneshot(req("/api/v1/pair").method("POST").header("origin", "https://host.tail.ts.net:8734").header("x-m4code-request", "1").header("content-type", "application/json").body(Body::from(json!({"code":code,"name":"phone"}).to_string())).unwrap()).await.unwrap();
        assert_eq!(paired.status(), StatusCode::OK);
        let cookie = paired.headers()[header::SET_COOKIE].to_str().unwrap();
        assert!(cookie.contains("HttpOnly") && cookie.contains("Secure"));
        let info = app.oneshot(req("/api/v1/info").header("cookie", cookie).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(info.status(), StatusCode::OK);
    }
}
