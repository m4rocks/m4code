//! Private mobile companion. The server owns HTTP, credentials and push; GPUI owns all sessions.
pub mod auth;
pub mod protocol;
mod push;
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
}
impl Default for Remote {
    fn default() -> Self {
        let base = crate::datadir::data_dir();
        let config = std::fs::read(base.join("remote.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { config, auth: Arc::new(Mutex::new(Auth::load(base.join("remote-credentials.json")))), error: None, setting_up: false, epoch: uuid::Uuid::new_v4().to_string(), jobs: None, stop: None, server: None, push: None }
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
