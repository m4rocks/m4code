//! Remote host server & client plumbing. The axum server owns HTTP/WebSocket, credentials, and push; GPUI owns sessions.
#[cfg(native)]
pub mod auth;
#[cfg(native)]
pub mod client;
pub mod hosts;
#[cfg(native)]
pub mod protocol;
#[cfg(native)]
mod push;
#[cfg(native)]
pub mod qr;
#[cfg(native)]
pub mod rpc;
#[cfg(native)]
mod server;
#[cfg(native)]
pub mod tailscale;
#[cfg(not(native))]
pub mod web_link;

#[cfg(native)]
use std::sync::{Arc, Mutex, OnceLock};
#[cfg(native)]
use auth::{Auth, Config};
#[cfg(native)]
use m4code_protocol::rpc::HostNotification;
#[cfg(native)]
use m4code_protocol::workspace::ConnectedClient;
#[cfg(native)]
use rpc::RpcJob;

pub const PORT: u16 = 8734;

#[cfg(not(native))]
#[derive(Clone, Default)]
pub struct WebRemoteConfig {
    pub enabled: bool,
    pub origin: String,
}

#[cfg(not(native))]
#[derive(Default)]
pub struct Remote {
    pub config: WebRemoteConfig,
    pub error: Option<String>,
    pub setting_up: bool,
    pub epoch: String,
    pub machine: String,
    pub web_link: web_link::WebLink,
    pub web_token: String,
    pub pending_session_subs: std::collections::HashMap<u64, (String, String)>,
    pub host_id: Option<String>,
    pub paired_hosts: Vec<hosts::PairedHost>,
    pub reconnect_backoff_secs: u64,
    pub next_reconnect_at: Option<web_time::Instant>,
    pub last_reconnect_seq: u64,
    /// Whether this browser gets Web Push alerts; `None` until the service worker answers.
    pub push: Option<bool>,
    pub push_busy: bool,
    pub connect_origin: Option<gpui::Entity<gpui_kit::component::input::InputState>>,
    pub connect_code: Option<gpui::Entity<gpui_kit::component::input::InputState>>,
}

#[cfg(not(native))]
impl Remote {
    pub fn running(&self) -> bool { false }
    pub fn notify(&self, _session: &str, _body: &str) {}
}

#[cfg(native)]
/// Shared tokio runtime for both the incoming host server and outgoing desktop-to-desktop WebSocket clients.
pub fn runtime() -> &'static tokio::runtime::Runtime {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("failed to build remote tokio runtime")
    })
}

#[cfg(native)]
pub struct Remote {
    pub config: Config,
    pub auth: Arc<Mutex<Auth>>,
    pub error: Option<String>,
    /// Tailscale detection is running.
    pub setting_up: bool,
    pub epoch: String,
    pub machine: String,
    pub tailscale_login: Option<String>,
    pub rpc_jobs: Option<tokio::sync::mpsc::Receiver<RpcJob>>,
    pub notifications: Option<tokio::sync::broadcast::Sender<HostNotification>>,
    pub connected_clients: Arc<Mutex<std::collections::HashMap<u64, ConnectedClient>>>,
    stop: Option<tokio::sync::watch::Sender<bool>>,
    server: Option<tokio::task::JoinHandle<()>>,
    push: Option<tokio::sync::mpsc::Sender<push::Notice>>,
    qr_cache: Mutex<Option<(String, Arc<gpui::Image>, u32)>>,
    pub last_auth_revision: u64,
    pub had_active_qr: bool,
    pub workspace_seq: u64,
    pub last_workspace_digest: String,
    pub session_seqs: std::collections::HashMap<String, (u64, String)>,
}

#[cfg(native)]
impl Default for Remote {
    fn default() -> Self {
        let base = crate::datadir::data_dir();
        let mut config: Config = std::fs::read(base.join("remote.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        config.ensure_host_id();
        Self {
            config,
            auth: Arc::new(Mutex::new(Auth::load(base.join("remote-credentials.json")))),
            error: None,
            setting_up: false,
            epoch: uuid::Uuid::new_v4().to_string(),
            machine: rpc::local_machine_name(),
            tailscale_login: None,
            rpc_jobs: None,
            notifications: None,
            connected_clients: Arc::default(),
            stop: None,
            server: None,
            push: None,
            qr_cache: Mutex::default(),
            last_auth_revision: 0,
            had_active_qr: false,
            workspace_seq: 0,
            last_workspace_digest: String::new(),
            session_seqs: std::collections::HashMap::new(),
        }
    }
}

#[cfg(native)]
impl Remote {
    pub fn running(&self) -> bool { self.stop.is_some() }
    pub fn host_id(&self) -> &str { &self.config.host_id }
    pub fn save(&self) -> Result<(), String> { auth::write_private(&crate::datadir::data_dir().join("remote.json"), &self.config) }

    /// Currently connected WebSocket clients on this host.
    pub fn clients(&self) -> Vec<ConnectedClient> {
        let mut list: Vec<ConnectedClient> = self.connected_clients.lock().unwrap().values().cloned().collect();
        list.sort_by(|a, b| a.connected_at.cmp(&b.connected_at).then_with(|| a.name.cmp(&b.name)));
        list
    }

    /// Broadcast a protocol notification to all subscribed WebSocket clients.
    pub fn emit(&self, notification: HostNotification) {
        if let Some(tx) = &self.notifications {
            let _ = tx.send(notification);
        }
    }

    /// Serve the web client and WebSocket RPC on localhost for `origin`.
    pub fn start(&mut self, origin: String) -> Result<(), String> {
        self.shutdown();
        let host_id = self.config.ensure_host_id();
        let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, PORT))
            .map_err(|e| format!("Could not listen on localhost:{PORT}: {e}"))?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let (rpc_tx, rpc_rx) = tokio::sync::mpsc::channel(64);
        let (notif_tx, _) = tokio::sync::broadcast::channel(256);
        let (stop, mut shutdown) = tokio::sync::watch::channel(false);
        let (push, notices) = tokio::sync::mpsc::channel(64);
        self.epoch = uuid::Uuid::new_v4().to_string();

        let mut extra_origins = Vec::new();
        if !self.config.web_origin.trim().is_empty()
            && let Ok(valid) = auth::validated_origin(&self.config.web_origin)
        {
            extra_origins.push(valid);
        }
        if let Ok(env_web) = std::env::var("M4CODE_WEB_ORIGIN")
            && let Ok(valid) = auth::validated_origin(&env_web)
        {
            extra_origins.push(valid);
        }

        self.connected_clients.lock().unwrap().clear();
        let state = server::State::new(
            server::Config {
                origin,
                extra_origins,
                host_id,
                machine: self.machine.clone(),
                tailscale_login: self.tailscale_login.clone(),
            },
            self.auth.clone(),
            self.connected_clients.clone(),
            rpc_tx,
            notif_tx.clone(),
            shutdown.clone(),
        );
        let app = server::router(state.clone());
        let server = runtime().spawn(async move {
            let Ok(listener) = tokio::net::TcpListener::from_std(listener) else { return };
            let push_task = tokio::spawn(push::worker(state.auth.clone(), state.origin.clone(), notices));
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async move { let _ = shutdown.changed().await; })
                .await;
            push_task.abort();
        });
        self.stop = Some(stop);
        self.server = Some(server);
        self.rpc_jobs = Some(rpc_rx);
        self.notifications = Some(notif_tx);
        self.push = Some(push);
        self.error = None;
        Ok(())
    }

    pub fn shutdown(&mut self) {
        if let Some(stop) = self.stop.take() { let _ = stop.send(true); }
        self.rpc_jobs = None;
        self.notifications = None;
        self.push = None;
        if let Some(server) = self.server.take() {
            runtime().block_on(async {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(1), server).await;
            });
        }
        self.auth.lock().unwrap().clear_pair_code();
        *self.qr_cache.lock().unwrap() = None;
    }

    /// Current active pairing URL, cached QR image, and PNG pixel side, if a pairing token is live.
    pub fn pairing_qr(&self) -> Option<(String, Arc<gpui::Image>, u32)> {
        let code = self.auth.lock().unwrap().active_pair_code()?;
        let url = qr::pairing_url(&self.config.origin, &code);
        let mut cache = self.qr_cache.lock().unwrap();
        if let Some((cached_url, image, side)) = cache.as_ref() && cached_url == &url {
            return Some((url, image.clone(), *side));
        }
        let (png, side) = qr::render_png(&url).ok()?;
        let image = Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, png));
        *cache = Some((url.clone(), image.clone(), side));
        Some((url, image, side))
    }

    pub fn notify(&self, session: &str, body: &str) {
        if let Some(push) = &self.push { let _ = push.try_send(push::Notice { session: session.into(), body: body.into() }); }
    }

    #[cfg(feature = "screenshots")]
    pub fn fixture_running(&mut self, origin: &str, code: &str, devices: &[(&str, bool)]) {
        let (stop, _rx) = tokio::sync::watch::channel(false);
        self.stop = Some(stop);
        self.config.enabled = true;
        self.config.origin = origin.into();
        let mut auth = self.auth.lock().unwrap();
        auth.set_fixture_pair_code(code);
        auth.credentials.devices = devices.iter().enumerate().map(|(i, (name, push))| {
            let sub = push.then(|| web_push::SubscriptionInfo::new("https://example.invalid/push", "key", "auth"));
            auth::Device::fixture(&format!("dev-{i}"), name, sub)
        }).collect();
    }
}

#[cfg(native)]
impl Drop for Remote { fn drop(&mut self) { self.shutdown(); } }
