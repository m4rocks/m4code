//! The host: owns sessions, the store, files, git, terminals and language servers, and serves them to clients over
//! one WebSocket (`server.rs`). It never learns whether a window exists; the Tauri shell is just another client.

pub mod auth;
pub mod bridge;
pub mod importer;
pub mod rpc;
pub mod server;
pub mod session;
pub mod terminals;
pub mod usage;
pub mod workers;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::protocol::{Event, HarnessInfo, HostDescriptor, ModelInfo, NotifyKind, ThreadState, ThreadStatus, ThreadSummary, CAPABILITIES, PROTOCOL_VERSION};
use crate::store::db::{Db, now_ms};

/// A published event and, for thread-scoped ones, the thread it belongs to so only subscribers receive it.
#[derive(Clone, Debug)]
pub struct Published {
    pub thread: Option<String>,
    pub event: Event,
}

pub struct Host {
    pub db: Db,
    pub data: PathBuf,
    pub environment_id: String,
    pub host_name: String,
    events: broadcast::Sender<Published>,
    sessions: Mutex<HashMap<String, session::Handle>>,
    live: Mutex<HashMap<String, ThreadState>>,
    seq: std::sync::atomic::AtomicU64,
    titled: Mutex<HashSet<String>>,
    pub terminals: terminals::Terminals,
    pub auth: auth::Auth,
    harnesses: Mutex<Vec<HarnessInfo>>,
}

impl Host {
    /// Open the data folder and the database. Runs that were live when a previous host stopped are marked
    /// interrupted, and their threads reopen on demand.
    pub fn open(data: PathBuf) -> Result<Arc<Self>, String> {
        std::fs::create_dir_all(data.join("blobs")).map_err(|e| format!("Could not create {}: {e}", data.display()))?;
        let db = Db::open(&data.join("state.sqlite"))?;
        let environment_id = match db.setting("host", "environmentId").and_then(|v| v.as_str().map(String::from)) {
            Some(id) => id,
            None => {
                let id = uuid::Uuid::now_v7().to_string();
                db.set_setting("host", "environmentId", &json!(id));
                id
            }
        };
        let host_name = crate::platform::host_name();
        let (events, _) = broadcast::channel(4096);
        let host = Arc::new(Self {
            db,
            data,
            environment_id,
            host_name,
            events,
            sessions: Default::default(),
            live: Default::default(),
            seq: Default::default(),
            titled: Default::default(),
            terminals: Default::default(),
            auth: auth::Auth::default(),
            harnesses: Default::default(),
        });
        host.recover();
        Ok(host)
    }

    /// Threads that were working when the last host stopped: their runs end as interrupted, and those that had a turn
    /// in flight reopen so the user sees them again (lifetime rule 6). Nothing is re-sent: the prompt was delivered.
    fn recover(self: &Arc<Self>) {
        for (run, thread_id) in self.db.interrupted_runs() {
            self.db.end_run(run, "interrupted", None, Some(("host_stopped", "The host stopped during this turn.")));
            if let Some(mut thread) = self.db.thread(&thread_id) {
                thread.status = ThreadStatus::Closed;
                thread.status_reason = Some("The host stopped during the last turn. Send a message to continue.".into());
                self.db.update_thread(&thread);
            }
        }
        for mut thread in self.db.threads() {
            if !matches!(thread.status, ThreadStatus::Closed | ThreadStatus::Failed | ThreadStatus::Limited) {
                thread.status = ThreadStatus::Closed;
                self.db.update_thread(&thread);
            }
        }
    }

    pub fn descriptor(&self) -> HostDescriptor {
        HostDescriptor {
            environment_id: self.environment_id.clone(),
            host_name: self.host_name.clone(),
            protocol_version: PROTOCOL_VERSION,
            version: env!("CARGO_PKG_VERSION").into(),
            capabilities: CAPABILITIES.iter().map(|c| c.to_string()).collect(),
            pairing_open: self.auth.pairing_open(),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Published> {
        self.events.subscribe()
    }

    pub fn next_seq(&self) -> u64 {
        self.seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1
    }

    pub fn seq(&self) -> u64 {
        self.seq.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn publish(&self, event: Event) {
        let _ = self.events.send(Published { thread: None, event });
    }

    pub fn publish_thread(&self, event: Event, thread: &str) {
        let _ = self.events.send(Published { thread: Some(thread.to_string()), event });
    }

    // ---- settings -----------------------------------------------------------------------------------------------

    /// The environment settings, in the legacy `Settings` shape the harness adapters read.
    pub fn settings(&self) -> crate::store::Settings {
        self.db.setting("environment", "settings").and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default()
    }

    pub fn settings_value(&self) -> Value {
        let mut value = serde_json::to_value(self.settings()).unwrap_or(Value::Null);
        // The client's own keys live beside the adapter's.
        if let (Some(object), Some(Value::Object(extra))) = (value.as_object_mut(), self.db.setting("environment", "client")) {
            object.insert("client".into(), Value::Object(extra));
        }
        value
    }

    /// Set one dot-path in the settings and publish the result. A path under `client.` is stored as given; anything
    /// else must still decode as `Settings`, so a typo cannot corrupt what the adapters read.
    pub fn set_setting(&self, path: &str, value: Value) -> Result<(), String> {
        if let Some(rest) = path.strip_prefix("client.") {
            let mut client = self.db.setting("environment", "client").unwrap_or_else(|| json!({}));
            set_path(&mut client, rest, value);
            self.db.set_setting("environment", "client", &client);
        } else {
            let mut current = serde_json::to_value(self.settings()).map_err(|e| e.to_string())?;
            set_path(&mut current, path, value);
            let parsed: crate::store::Settings = serde_json::from_value(current).map_err(|e| format!("That setting is not valid: {e}"))?;
            self.db.set_setting("environment", "settings", &serde_json::to_value(parsed).map_err(|e| e.to_string())?);
        }
        self.publish(Event::Settings { settings: self.settings_value() });
        Ok(())
    }

    // ---- threads ------------------------------------------------------------------------------------------------

    /// Persist a thread row and tell every client.
    pub fn save_thread(&self, thread: ThreadSummary) {
        self.db.update_thread(&thread);
        self.publish(Event::Thread { seq: self.next_seq(), thread });
    }

    pub fn live_state(&self, id: &str) -> ThreadState {
        self.live.lock().unwrap().get(id).cloned().unwrap_or_else(|| ThreadState {
            queued: self.db.queued(id),
            checkpoints: self.db.checkpoints(id),
            ..Default::default()
        })
    }

    pub fn set_live_state(&self, id: &str, state: ThreadState) {
        self.live.lock().unwrap().insert(id.to_string(), state);
    }

    /// The thread's session actor, started when there is none.
    pub fn session(self: &Arc<Self>, id: &str) -> session::Handle {
        let mut sessions = self.sessions.lock().unwrap();
        sessions.entry(id.to_string()).or_insert_with(|| session::spawn(self.clone(), id.to_string())).clone()
    }

    pub fn running_session(&self, id: &str) -> Option<session::Handle> {
        self.sessions.lock().unwrap().get(id).cloned()
    }

    pub fn forget_session(&self, id: &str) {
        self.sessions.lock().unwrap().remove(id);
        self.live.lock().unwrap().remove(id);
    }

    pub fn running_count(&self) -> usize {
        self.db.threads().iter().filter(|t| matches!(t.status, ThreadStatus::Working | ThreadStatus::NeedsYou | ThreadStatus::Starting)).count()
    }

    pub fn stop_all(&self) {
        for handle in self.sessions.lock().unwrap().values() {
            handle.send(session::Command::Stop);
        }
    }

    /// Name a thread from its first prompt: a short cut at once, then the cheapest model's title when one answers (D48).
    pub fn maybe_title(self: &Arc<Self>, id: &str, prompt: &str) {
        if !self.titled.lock().unwrap().insert(id.to_string()) {
            return;
        }
        let Some(mut thread) = self.db.thread(id) else { return };
        if thread.title != "New session" {
            return;
        }
        let first_line = prompt.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
        let mut short: String = first_line.chars().take(60).collect();
        if first_line.chars().count() > 60 {
            short.push('…');
        }
        if short.is_empty() {
            return;
        }
        thread.title = short;
        self.save_thread(thread);
        let host = self.clone();
        let id = id.to_string();
        let prompt = prompt.chars().take(2000).collect::<String>();
        tokio::spawn(async move {
            let settings = host.settings();
            let model = workers::side_job_model(&settings);
            let Some(model) = model else { return };
            let timeout = tokio::time::sleep(std::time::Duration::from_secs(45));
            let generated = crate::harness::text_generation::complete(
                &model,
                vec![],
                "Write a title of at most six words for the coding task below. Reply with the title only, no quotes, no trailing period.",
                &prompt,
                timeout,
            ).await;
            if let Ok(title) = generated {
                let title = title.trim().trim_matches('"').trim().to_string();
                if !title.is_empty() && title.len() < 120
                    && let Some(mut thread) = host.db.thread(&id)
                {
                    thread.title = title;
                    host.save_thread(thread);
                }
            }
        });
    }

    pub fn notify(&self, thread_id: Option<&str>, title: &str, body: &str, kind: NotifyKind) {
        self.publish(Event::Notify { thread_id: thread_id.map(String::from), title: title.into(), body: body.into(), kind });
    }

    /// A usage window ran out mid-turn: apply the thread's limit policy (D48).
    pub fn on_limited(self: &Arc<Self>, id: &str, _ordinal: u32) {
        workers::apply_limit_policy(self, id);
    }

    // ---- attachments --------------------------------------------------------------------------------------------

    pub fn blob_path(&self, sha: &str) -> PathBuf {
        self.data.join("blobs").join(sha)
    }

    /// The ACP content block for an attachment: an image inline, anything else as a link to the file.
    pub fn attachment_block(&self, id: &str, thread_id: &str) -> Option<Value> {
        let (sha, name, mime) = self.db.claim_attachment(id, thread_id)?;
        let path = self.blob_path(&sha);
        if mime.starts_with("image/") {
            use base64::Engine;
            let bytes = std::fs::read(&path).ok()?;
            Some(json!({"type": "image", "mimeType": mime, "data": base64::engine::general_purpose::STANDARD.encode(bytes)}))
        } else {
            let uri = url::Url::from_file_path(&path).ok()?.to_string();
            Some(json!({"type": "resource_link", "uri": uri, "name": name, "mimeType": mime}))
        }
    }

    // ---- harnesses ----------------------------------------------------------------------------------------------

    pub fn harnesses(&self) -> Vec<HarnessInfo> {
        let cached = self.harnesses.lock().unwrap().clone();
        if !cached.is_empty() {
            return cached;
        }
        let fresh = self.probe_harnesses();
        *self.harnesses.lock().unwrap() = fresh.clone();
        fresh
    }

    /// What each harness can do and why one cannot run, in words (`harness.doctor`).
    pub fn probe_harnesses(&self) -> Vec<HarnessInfo> {
        let settings = self.settings();
        let enabled = settings.enabled_harnesses_list();
        crate::harness::Harness::registered().map(|harness| {
            let adapter = harness.adapter();
            let problem = if std::env::var("M4CODE_ACP_SERVER").is_ok_and(|s| !s.is_empty()) {
                None
            } else {
                (adapter.server)().err()
            };
            let mut models: Vec<ModelInfo> = settings.aggregated_models_for(&[harness]).into_iter()
                .map(|m| ModelInfo { id: m.id, name: m.name }).collect();
            if models.is_empty() {
                models = (adapter.default_models)().into_iter().map(|m| ModelInfo { id: m.id, name: m.name }).collect();
            }
            let modes = settings.harness_modes.get(harness.key()).cloned().unwrap_or_default();
            let permissions = if modes.is_empty() {
                crate::harness::permission::Permission::ALL.into_iter().filter(|p| p.native(harness).is_some()).collect()
            } else {
                crate::harness::permission::offered(harness, &modes)
            };
            let caps = &adapter.capabilities;
            let capabilities = [
                ("rewind", caps.rewind.allowed()),
                ("fork", caps.fork.allowed()),
                ("compaction", adapter.compact_command.is_some() || caps.compaction_fallback.allowed()),
                ("textGeneration", caps.text_generation.allowed()),
                ("subagents", caps.spawns_subagents.allowed()),
                ("usage", adapter.usage.is_some()),
                ("images", true),
                ("steering", true),
            ].into_iter().filter(|(_, on)| *on).map(|(name, _)| name.to_string()).collect();
            HarnessInfo {
                harness,
                name: adapter.name.into(),
                enabled: enabled.contains(&harness),
                problem,
                models,
                efforts: crate::harness::defaults::Effort::ALL.to_vec(),
                permissions,
                capabilities,
            }
        }).collect()
    }

    pub fn refresh_harnesses(&self) {
        let fresh = self.probe_harnesses();
        *self.harnesses.lock().unwrap() = fresh.clone();
        self.publish(Event::Harnesses { harnesses: fresh });
    }

    /// Paths a client may read or write: under a project, a thread's folder, or the user's home.
    pub fn allowed_path(&self, path: &Path) -> bool {
        let Ok(path) = std::path::absolute(path) else { return false };
        let home = directories::BaseDirs::new().map(|d| d.home_dir().to_path_buf());
        home.is_some_and(|home| path.starts_with(home))
            || self.db.projects().iter().any(|p| path.starts_with(&p.path))
            || path.starts_with(&self.data)
    }
}

fn set_path(target: &mut Value, path: &str, value: Value) {
    let mut cursor = target;
    let parts: Vec<&str> = path.split('.').filter(|p| !p.is_empty()).collect();
    for (i, part) in parts.iter().enumerate() {
        if !cursor.is_object() {
            *cursor = json!({});
        }
        let object = cursor.as_object_mut().unwrap();
        if i == parts.len() - 1 {
            object.insert(part.to_string(), value);
            return;
        }
        cursor = object.entry(part.to_string()).or_insert_with(|| json!({}));
    }
}

/// A thread row for a new session.
pub fn new_thread(cwd: &str, project_id: Option<String>, harness: crate::harness::Harness) -> ThreadSummary {
    let now = now_ms();
    ThreadSummary {
        id: uuid::Uuid::now_v7().to_string(),
        project_id,
        cwd: cwd.into(),
        title: "New session".into(),
        harness,
        status: ThreadStatus::Closed,
        created_at: now,
        last_activity: now,
        last_visited_at: Some(now),
        ..Default::default()
    }
}

/// What `--host` and the GUI share: open the store, start the background jobs, and serve.
pub struct Started {
    pub host: Arc<Host>,
    pub addr: std::net::SocketAddr,
    pub server: tokio::task::JoinHandle<()>,
    /// Held for the process's life: one host per data folder.
    _lock: Option<std::fs::File>,
}

pub struct Options {
    pub data: PathBuf,
    pub bind: std::net::SocketAddr,
    pub allow_any_bind: bool,
}

impl Options {
    pub fn from_args(args: &[String]) -> Result<Self, String> {
        let value = |flag: &str| args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).cloned();
        let data = value("--data").map(PathBuf::from).unwrap_or_else(crate::datadir::data_dir);
        let port = value("--port").map(|p| p.parse::<u16>().map_err(|_| format!("--port {p} is not a port number"))).transpose()?
            .or_else(|| std::env::var("M4CODE_HOST_PORT").ok().and_then(|p| p.parse().ok()));
        let bind = match value("--bind") {
            Some(bind) => bind.parse().map_err(|_| format!("--bind {bind} is not an address like 127.0.0.1:8734"))?,
            None => std::net::SocketAddr::from(([127, 0, 0, 1], port.unwrap_or(0))),
        };
        Ok(Self { data, bind, allow_any_bind: args.iter().any(|a| a == "--allow-bind") })
    }
}

/// Make `--data` the data folder for everything that finds it by itself: the MCP helper and its request files, the
/// legacy store paths. Without this a host on a test folder would read and answer the real app's tool requests.
pub fn use_data_dir(data: &Path) {
    // SAFETY: called from `main` before the runtime or any other thread starts.
    unsafe { std::env::set_var("M4CODE_DATA_DIR", data) };
}

/// Where a running host advertises itself to a second GUI on the same data folder (lifetime rule 5). Written 0600.
pub fn advert_path(data: &Path) -> PathBuf {
    data.join("host.json")
}

pub fn read_advert(data: &Path) -> Option<(String, String)> {
    let text = std::fs::read_to_string(advert_path(data)).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    Some((value["url"].as_str()?.to_string(), value["token"].as_str()?.to_string()))
}

pub enum Launch {
    Started(Started),
    /// Another process owns the data folder; attach to it instead.
    Attach { url: String, token: String },
}

pub async fn start(options: Options) -> Result<Launch, String> {
    std::fs::create_dir_all(&options.data).map_err(|e| format!("Could not create {}: {e}", options.data.display()))?;
    let lock = match crate::datadir::lock(&options.data, std::time::Duration::from_millis(500)) {
        Ok(Some(lock)) => Some(lock),
        Ok(None) => {
            return match read_advert(&options.data) {
                Some((url, token)) => Ok(Launch::Attach { url, token }),
                None => Err(format!("Another m4code is using {} and did not say where it listens.", options.data.display())),
            };
        }
        Err(_) => None,
    };
    let host = Host::open(options.data.clone())?;
    let (bound, server) = server::serve(host.clone(), options.bind, options.allow_any_bind).await?;
    let advert = json!({"url": format!("ws://{}/ws", bound.addr), "http": format!("http://{}", bound.addr), "token": host.auth.bootstrap(), "pid": std::process::id()});
    let path = advert_path(&options.data);
    let _ = crate::datadir::write_atomic(&path, &advert.to_string());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    workers::start(host.clone());
    bridge::start(host.clone());
    Ok(Launch::Started(Started { host, addr: bound.addr, server, _lock: lock }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn set_path_creates_nested_objects() {
        let mut value = json!({"a": 1});
        set_path(&mut value, "b.c", json!(true));
        assert_eq!(value, json!({"a": 1, "b": {"c": true}}));
        set_path(&mut value, "a", json!(2));
        assert_eq!(value["a"], 2);
    }
}
