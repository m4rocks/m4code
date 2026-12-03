//! Private mobile companion. The server owns HTTP, credentials and push; GPUI owns all sessions.
pub mod auth;
pub mod protocol;
mod push;
pub mod qr;
mod server;
pub mod tailscale;

use std::sync::{Arc, Mutex};
use auth::{Auth, Config};
use protocol::Job;

pub const PORT: u16 = 8734;

pub struct Remote {
    pub config: Config,
    pub auth: Arc<Mutex<Auth>>,
    pub error: Option<String>,
    /// Tailscale detection is running.
    pub setting_up: bool,
    pub epoch: String,
    pub jobs: Option<tokio::sync::mpsc::Receiver<Job>>,
    stop: Option<tokio::sync::watch::Sender<bool>>,
    server: Option<std::thread::JoinHandle<()>>,
    push: Option<tokio::sync::mpsc::Sender<push::Notice>>,
    qr_cache: Mutex<Option<(String, Arc<gpui::Image>, u32)>>,
    pub last_auth_revision: u64,
    pub had_active_qr: bool,
}
impl Default for Remote {
    fn default() -> Self {
        let base = crate::datadir::data_dir();
        let config = std::fs::read(base.join("remote.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { config, auth: Arc::new(Mutex::new(Auth::load(base.join("remote-credentials.json")))), error: None, setting_up: false, epoch: uuid::Uuid::new_v4().to_string(), jobs: None, stop: None, server: None, push: None, qr_cache: Mutex::default(), last_auth_revision: 0, had_active_qr: false }
    }
}
impl Remote {
    pub fn running(&self) -> bool { self.stop.is_some() }
    pub fn save(&self) -> Result<(), String> { auth::write_private(&crate::datadir::data_dir().join("remote.json"), &self.config) }
    /// Serve the mobile app and API on localhost for `origin`, the address phones open.
    pub fn start(&mut self, origin: String, theme: String) -> Result<(), String> {
        self.shutdown();
        let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, PORT)).map_err(|e| format!("Could not listen on localhost:{PORT}: {e}"))?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().map_err(|e| e.to_string())?;
        let (jobs, queue) = tokio::sync::mpsc::channel(32);
        let (stop, mut shutdown) = tokio::sync::watch::channel(false);
        let (push, notices) = tokio::sync::mpsc::channel(64);
        self.epoch = uuid::Uuid::new_v4().to_string();
        let state = server::State::new(origin, self.epoch.clone(), self.auth.clone(), jobs, theme, shutdown.clone());
        let app = server::router(state.clone());
        let server = std::thread::spawn(move || runtime.block_on(async move {
            let Ok(listener) = tokio::net::TcpListener::from_std(listener) else { return };
            let push_task = tokio::spawn(push::worker(state.auth.clone(), state.origin.clone(), notices));
            let _ = axum::serve(listener, app).with_graceful_shutdown(async move { let _ = shutdown.changed().await; }).await;
            push_task.abort();
        }));
        self.stop = Some(stop);
        self.server = Some(server);
        self.jobs = Some(queue);
        self.push = Some(push);
        self.error = None;
        Ok(())
    }
    pub fn shutdown(&mut self) {
        if let Some(stop) = self.stop.take() { let _ = stop.send(true); }
        self.jobs = None;
        self.push = None;
        if let Some(server) = self.server.take() { let _ = server.join(); }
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
impl Drop for Remote { fn drop(&mut self) { self.shutdown(); } }
