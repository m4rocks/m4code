//! The host: owns sessions, the store, files, git, terminals and language servers, and serves them to clients over
//! one WebSocket (`server.rs`). It never learns whether a window exists; the Tauri shell is just another client.

pub mod attached;
pub mod auth;
pub mod bridge;
pub mod check;
pub mod fresh;
mod intelligence;
pub mod lsp;
mod outbox;
pub mod peers;
pub mod push;
mod replication;
pub mod rpc;
pub mod server;
pub mod session;
pub mod subagents;
pub mod terminals;
pub mod usage;
pub mod workers;
pub mod watch;
pub mod worktrees;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::harness::thread::Entry;
use crate::protocol::github::{AttachedGithub, GithubState};
use crate::protocol::{Device, EntryOrigin, ErrorCode, Event, HarnessInfo, HostDescriptor, MachineKind, ModelInfo, NotifyKind, QueuedMessage, RpcError, ThreadState, ThreadStatus, ThreadSummary, CAPABILITIES, PROTOCOL_VERSION};
use crate::store::db::{Db, now_ms};

/// A published event and, for thread-scoped ones, the thread it belongs to so only subscribers receive it.
#[derive(Clone, Debug)]
pub struct Published {
    pub thread: Option<String>,
    /// The one socket the event is for: the output of a terminal or a language server that socket opened. Decided
    /// when it is published, since the terminal may be gone by the time a socket's queue reaches it.
    pub socket: Option<String>,
    pub event: Event,
    pub native_only: bool,
}

/// How long an agent started ahead of a message waits for one: long enough to write it, short enough that a box typed in
/// and left does not keep a program running.
const WARM_FOR: std::time::Duration = std::time::Duration::from_secs(600);

const UPDATE_BUSY: &str = "Finish active sessions, clear queued messages and close terminals before updating.";

pub struct Host {
    pub db: Db,
    /// Held while an upload stores its file and its row, and while the sweep deletes files no row names.
    pub blobs: Mutex<()>,
    pub data: PathBuf,
    pub environment_id: String,
    pub host_name: String,
    events: broadcast::Sender<Published>,
    sessions: Mutex<HashMap<String, session::Handle>>,
    live: Mutex<HashMap<String, ThreadState>>,
    /// Estimated prompt-cache expiry deadlines (unix ms) mirrored by live session actors.
    cache_deadlines: Mutex<HashMap<String, i64>>,
    /// What each running session is currently doing (tool title or `"Thinking…"`), merged into `ThreadSummary`.
    current_steps: Mutex<HashMap<String, String>>,
    github_refresh: tokio::sync::Notify,
    /// Only a standalone host accepts a handoff to the local desktop installer.
    update_exit: std::sync::OnceLock<tokio::sync::Notify>,
    seq: std::sync::atomic::AtomicU64,
    titled: Mutex<HashSet<String>>,
    pub terminals: terminals::Terminals,
    pub language_servers: lsp::LanguageServers,
    pub auth: auth::Auth,
    harnesses: Mutex<Vec<HarnessInfo>>,
    /// Harnesses whose models are being asked for, so a second refresh doesn't start a second adapter.
    probing: Mutex<HashSet<crate::harness::Harness>>,
    /// Why the last model lookup of a harness failed, shown as its problem until one succeeds.
    lookup_errors: Mutex<HashMap<crate::harness::Harness, String>>,
    /// Harnesses with a backoff retry timer already waiting, so manual rechecks cannot spawn duplicate chains.
    retry_scheduled: Mutex<HashSet<crate::harness::Harness>>,
    /// The loopback (or configured) listen address once the server is bound.
    listen_addr: Mutex<Option<std::net::SocketAddr>>,
    /// The Tailnet address reachable by remote clients once bound, if Tailscale is active.
    remote_addr: Mutex<Option<std::net::SocketAddr>>,
    /// The Tailscale Serve HTTPS origin (`https://<machine>.<tailnet>.ts.net:8734`), when active.
    public_url: Mutex<Option<String>>,
    /// Last error from `tailscale serve`, shown in Setup / Devices when HTTPS Serve could not be enabled.
    tailscale_https_error: Mutex<Option<String>>,
    /// Serialize incoming skill revisions across the filesystem work and its sync timestamp.
    /// Held while the managed skills change, by the user or by a linked device.
    skill_sync: tokio::sync::Mutex<()>,
    settings_edits: Mutex<()>,
    /// Peers learned transitively through directly linked peers.
    discovered_peers: Mutex<HashMap<String, peers::DiscoveredPeer>>,
    /// Active WebSocket connections mapped to their paired device id.
    active_connections: Mutex<HashMap<String, String>>,
    /// Windows reporting foreground presence, including unpaired local desktops. Peer sync sockets never report it.
    visible_connections: Mutex<HashSet<String>>,
    /// Threads each live socket currently has open (`threads.get` / `threads.unsubscribe`).
    thread_viewers: Mutex<HashMap<String, HashSet<String>>>,
    /// Threads whose automatic GitHub cleanup or close is waiting for those viewers to leave.
    deferred_github: Mutex<HashSet<String>>,
    /// Threads the GitHub watcher must check again now that no client views them.
    github_recheck: Mutex<HashSet<String>>,
    /// Paired clients reported by remote peers during sync.
    peer_clients: Mutex<HashMap<String, Vec<Device>>>,
    /// Sessions reported by remote peers during sync, so a client that cannot reach a host still sees its sessions.
    peer_threads: Mutex<HashMap<String, Vec<ThreadSummary>>>,
    /// This computer's kind, and the kinds other hosts gave during sync.
    machine: MachineKind,
    peer_machines: Mutex<HashMap<String, MachineKind>>,
    /// Serializes read-modify-write updates to persisted settings so concurrent writes cannot clobber each other.
    settings_lock: Mutex<()>,
    /// Linked peers whose background replica pull is currently running, so overlapping syncs don't stack pulls.
    pub(super) replica_pulls: Mutex<HashSet<String>>,
    /// Per-peer `(peer_id, thread_id) -> content_version` captures that failed permanently (e.g. >64 MiB), skipped until the version advances.
    pub(super) failed_pulls: Mutex<HashMap<(String, String), i64>>,
    /// Prevents automatic idle sleep while the host is running (display may still sleep), toggled via `wake_lock`.
    wake_lock: Mutex<Option<crate::platform::WakeLock>>,
    /// Sessions whose queue waits for deferred work (a queued handoff, a worktree switch) that has to happen between
    /// the turn running now and the next one. Counted, since both can be waiting at once.
    queue_holds: Mutex<HashMap<String, usize>>,
    /// Queued messages someone waits on a reply to (`send_session_message` with `wait`), with the entry their turn
    /// began at once the session sends them.
    watched_sends: Mutex<HashMap<String, Option<usize>>>,
    /// Held while a session changes its harness or its folder, which each stop its agent and start it again.
    places: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// The `run_check` commands running now.
    pub(super) checks: check::Checks,
}

/// One-time migration for the old `client.intelligence.scout` boolean toggle into `settings.scout_model`.
fn migrate_scout_setting(db: &Db) {
    let Some(mut client) = db.setting("environment", "client") else { return };
    let Some(removed) = client.get_mut("intelligence").and_then(Value::as_object_mut).and_then(|o| o.remove("scout")) else {
        return;
    };
    db.set_setting("environment", "client", &client);
    if removed == Value::Bool(false) {
        let mut settings = db.setting("environment", "settings").filter(Value::is_object).unwrap_or_else(|| json!({}));
        if let Some(obj) = settings.as_object_mut()
            && !obj.contains_key("scout_model")
        {
            obj.insert("scout_model".into(), json!("none"));
            db.set_setting("environment", "settings", &settings);
        }
    }
}

impl ThreadStatus {
    /// A turn is running, waits on the user, or is about to start.
    pub(crate) fn busy(self) -> bool {
        matches!(self, Self::Working | Self::Starting | Self::NeedsYou)
    }
}

impl QueuedMessage {
    /// A message made now, with no attachments.
    pub(crate) fn new(text: impl Into<String>, origin: Option<EntryOrigin>) -> Self {
        Self { id: uuid::Uuid::now_v7().to_string(), text: text.into(), attachments: vec![], created_at: now_ms(), origin, handoff: None }
    }
}

/// Set `key` to `value`. Whether that changed anything.
fn replace<T: PartialEq>(map: &mut HashMap<String, T>, key: &str, value: T) -> bool {
    let changed = map.get(key) != Some(&value);
    if changed {
        map.insert(key.to_string(), value);
    }
    changed
}

/// Whether a dev or test host's agent stands in for every harness, whose real CLIs must then stay out of it.
fn has_fake_agent() -> bool {
    std::env::var("M4CODE_ACP_SERVER").is_ok_and(|server| !server.is_empty())
}

impl Host {
    /// Open the data folder and the database. Runs that were live when a previous host stopped are marked
    /// interrupted, and their threads reopen on demand.
    pub fn open(data: PathBuf) -> Result<Arc<Self>, String> {
        std::fs::create_dir_all(data.join("blobs")).map_err(|e| format!("Could not create {}: {e}", data.display()))?;
        let db = Db::open(&Db::path(&data))?;
        db.release_all_commands();
        migrate_scout_setting(&db);
        let environment_id = match db.setting("host", "environmentId").and_then(|v| v.as_str().map(String::from)) {
            Some(id) => id,
            None => {
                let id = uuid::Uuid::now_v7().to_string();
                db.set_setting("host", "environmentId", &json!(id));
                id
            }
        };
        // A dev build says so in its name, so the devices list and linked desktops tell it from the installed app.
        let host_name = std::env::var("M4CODE_HOST_NAME").ok().filter(|name| !name.trim().is_empty()).unwrap_or_else(|| {
            let name = crate::platform::host_name();
            if crate::datadir::DEV && !cfg!(test) { format!("{name} (dev)") } else { name }
        });
        let (events, _) = broadcast::channel(4096);
        let host = Arc::new(Self {
            db,
            data,
            environment_id,
            host_name,
            events,
            sessions: Default::default(),
            live: Default::default(),
            cache_deadlines: Default::default(),
            current_steps: Default::default(),
            github_refresh: Default::default(),
            update_exit: Default::default(),
            seq: Default::default(),
            titled: Default::default(),
            terminals: Default::default(),
            language_servers: Default::default(),
            auth: auth::Auth::default(),
            harnesses: Default::default(),
            probing: Default::default(),
            lookup_errors: Default::default(),
            retry_scheduled: Default::default(),
            listen_addr: Default::default(),
            remote_addr: Default::default(),
            public_url: Default::default(),
            tailscale_https_error: Default::default(),
            skill_sync: Default::default(),
            settings_edits: Default::default(),
            discovered_peers: Default::default(),
            active_connections: Default::default(),
            visible_connections: Default::default(),
            thread_viewers: Default::default(),
            deferred_github: Default::default(),
            github_recheck: Default::default(),
            peer_clients: Default::default(),
            peer_threads: Default::default(),
            machine: crate::platform::machine_kind(),
            peer_machines: Default::default(),
            settings_lock: Default::default(),
            replica_pulls: Default::default(),
            failed_pulls: Default::default(),
            wake_lock: Default::default(),
            queue_holds: Default::default(),
            blobs: Default::default(),
            watched_sends: Default::default(),
            places: Default::default(),
            checks: Default::default(),
        });
        host.recover();
        Ok(host)
    }

    /// Threads that were working when the last host stopped: their runs end as interrupted, and those that had a turn
    /// in flight reopen so the user sees them again (lifetime rule 6). Nothing is re-sent: the prompt was delivered. One
    /// still being got ready for its agent was not, and goes back to the queue.
    fn recover(self: &Arc<Self>) {
        for thread in self.db.threads() {
            session::requeue_unsent(&self.db, &thread.id);
        }
        for (run, thread_id) in self.db.interrupted_runs() {
            self.db.end_run(run, "interrupted", None, Some(("host_stopped", "The host stopped during this turn.")));
            self.db.set_status(&thread_id, ThreadStatus::Stopped, Some("The host stopped during the last turn. Send a message to continue."), false);
        }
        for thread in self.db.threads() {
            if !matches!(thread.status, ThreadStatus::Stopped | ThreadStatus::Failed | ThreadStatus::Limited) {
                self.db.set_status(&thread.id, ThreadStatus::Stopped, None, false);
            }
        }
    }

    /// Address another machine or hosted web client can reach this host at (prefers Tailscale HTTPS Serve, then the
    /// Tailnet listener, then loopback).
    pub fn pair_address(&self) -> Option<String> {
        if let Some(url) = self.public_url.lock().unwrap().clone() {
            return Some(url);
        }
        let addr = (*self.remote_addr.lock().unwrap()).or(*self.listen_addr.lock().unwrap())?;
        Some(format!("http://{addr}"))
    }

    /// Keeps a session's queue from sending anything until a matching `release_queue`.
    pub fn hold_queue(&self, id: &str) {
        *self.queue_holds.lock().unwrap().entry(id.to_string()).or_default() += 1;
    }

    /// Lifts one hold. A session's actor does this as it takes `Command::Release`; anything else only when no actor
    /// will see that command.
    pub fn release_queue(&self, id: &str) {
        let mut holds = self.queue_holds.lock().unwrap();
        if let Some(count) = holds.get_mut(id) {
            *count -= 1;
            if *count == 0 {
                holds.remove(id);
            }
        }
    }

    pub fn clear_queue_holds(&self, id: &str) {
        self.queue_holds.lock().unwrap().remove(id);
    }

    pub fn queue_held(&self, id: &str) -> bool {
        self.queue_holds.lock().unwrap().contains_key(id)
    }

    pub(super) fn place_lock(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.places.lock().unwrap().entry(id.to_string()).or_default().clone()
    }

    pub fn watch_send(&self, message_id: &str) {
        self.watched_sends.lock().unwrap().insert(message_id.to_string(), None);
    }

    /// Records where a watched message's turn began. Messages nobody watches are not kept.
    pub fn note_send(&self, message_id: &str, entry_index: usize) {
        if let Some(at) = self.watched_sends.lock().unwrap().get_mut(message_id) {
            *at = Some(entry_index);
        }
    }

    pub fn sent_at(&self, message_id: &str) -> Option<usize> {
        self.watched_sends.lock().unwrap().get(message_id).copied().flatten()
    }

    pub fn unwatch_send(&self, message_id: &str) {
        self.watched_sends.lock().unwrap().remove(message_id);
    }

    pub fn public_url(&self) -> Option<String> {
        self.public_url.lock().unwrap().clone()
    }

    pub fn set_public_url(&self, url: Option<String>, error: Option<String>) {
        *self.public_url.lock().unwrap() = url;
        *self.tailscale_https_error.lock().unwrap() = error;
    }

    pub fn tailscale_https_error(&self) -> Option<String> {
        self.tailscale_https_error.lock().unwrap().clone()
    }

    pub fn listen_port(&self) -> Option<u16> {
        self.listen_addr.lock().unwrap().map(|addr| addr.port())
    }

    pub fn discovered_peers(&self) -> Vec<peers::DiscoveredPeer> {
        self.discovered_peers.lock().unwrap().values().cloned().collect()
    }

    /// Records a host heard of through a linked one. A host two linked peers both name keeps what the first one said
    /// while that one is still linked, so it does not flip between them, and announce a change, every sync.
    pub fn record_discovered_peer(&self, peer: peers::DiscoveredPeer) -> bool {
        let mut map = self.discovered_peers.lock().unwrap();
        if let Some(old) = map.get(&peer.host_id)
            && old.via_host_id != peer.via_host_id
            && self.db.peer(&old.via_host_id).is_some()
        {
            return false;
        }
        let id = peer.host_id.clone();
        replace(&mut map, &id, peer)
    }

    /// Drops the hosts heard of through `via` that it no longer names. Whether any went.
    pub fn prune_discovered_via(&self, via: &str, still_named: &HashSet<String>) -> bool {
        let mut map = self.discovered_peers.lock().unwrap();
        let gone: Vec<String> =
            map.values().filter(|p| p.via_host_id == via && !still_named.contains(&p.host_id)).map(|p| p.host_id.clone()).collect();
        let mut clients = self.peer_clients.lock().unwrap();
        let mut threads = self.peer_threads.lock().unwrap();
        for id in &gone {
            map.remove(id);
            clients.remove(id);
            threads.remove(id);
        }
        !gone.is_empty()
    }

    /// Forgets an unlinked host: itself, its clients, and every host heard of only through it.
    pub fn forget_peer(&self, host_id: &str) {
        self.prune_discovered_via(host_id, &HashSet::new());
        self.discovered_peers.lock().unwrap().remove(host_id);
        self.peer_clients.lock().unwrap().remove(host_id);
        self.peer_threads.lock().unwrap().remove(host_id);
    }

    pub fn register_device_connection(&self, connection_id: &str, device_id: &str) {
        self.active_connections.lock().unwrap().insert(connection_id.to_string(), device_id.to_string());
    }

    pub fn unregister_device_connection(&self, connection_id: &str) {
        self.active_connections.lock().unwrap().remove(connection_id);
        self.visible_connections.lock().unwrap().remove(connection_id);
    }

    /// Record that `connection_id` is (or is no longer) showing `thread_id`.
    pub fn set_thread_viewing(&self, connection_id: &str, thread_id: &str, viewing: bool) {
        if viewing {
            self.thread_viewers.lock().unwrap().entry(thread_id.to_string()).or_default().insert(connection_id.to_string());
        } else {
            self.stop_viewing(connection_id, Some(thread_id));
        }
    }

    /// Drop every viewing subscription held by a socket that disconnected.
    pub fn clear_connection_viewing(&self, connection_id: &str) {
        self.stop_viewing(connection_id, None);
    }

    /// Take a socket off `only` that thread, or off every one, and let go of those nobody shows any more.
    fn stop_viewing(&self, connection_id: &str, only: Option<&str>) {
        let mut released = Vec::new();
        self.thread_viewers.lock().unwrap().retain(|thread_id, connections| {
            if only.is_none_or(|only| only == thread_id) {
                connections.remove(connection_id);
            }
            if connections.is_empty() {
                released.push(thread_id.clone());
            }
            !connections.is_empty()
        });
        for thread_id in released {
            self.release_viewed_thread(&thread_id);
        }
    }

    pub fn thread_is_viewed(&self, thread_id: &str) -> bool {
        self.thread_viewers.lock().unwrap().get(thread_id).is_some_and(|connections| !connections.is_empty())
    }

    /// Postpone automatic GitHub cleanup or closing while a client is viewing the session; leaving will retry.
    pub fn defer_github_automation(&self, thread_id: &str) {
        self.deferred_github.lock().unwrap().insert(thread_id.to_string());
        // A viewer may have left between the caller's check and this insert.
        if !self.thread_is_viewed(thread_id) {
            self.release_viewed_thread(thread_id);
        }
    }

    pub fn take_github_recheck(&self) -> HashSet<String> {
        std::mem::take(&mut *self.github_recheck.lock().unwrap())
    }

    fn release_viewed_thread(&self, thread_id: &str) {
        if !self.deferred_github.lock().unwrap().remove(thread_id) {
            return;
        }
        self.github_recheck.lock().unwrap().insert(thread_id.to_string());
        self.github_refresh.notify_one();
    }

    pub fn set_connection_visible(&self, connection_id: &str, visible: bool) {
        let mut windows = self.visible_connections.lock().unwrap();
        if visible {
            windows.insert(connection_id.to_string());
        } else {
            windows.remove(connection_id);
        }
    }

    pub fn devices_with_status(&self, current_device: Option<&str>) -> Vec<Device> {
        let active: HashSet<String> = self.active_connections.lock().unwrap().values().cloned().collect();
        let peer_links: HashSet<String> = self.db.peers().into_iter().filter_map(|p| p.return_device_id).collect();
        let mut devices = self.db.devices();
        for device in &mut devices {
            device.current = current_device == Some(device.id.as_str());
            device.online = active.contains(&device.id);
            device.peer_link = peer_links.contains(&device.id);
        }
        devices
    }

    pub fn record_peer_clients(&self, host_id: &str, mut clients: Vec<Device>) -> bool {
        for client in &mut clients {
            client.current = false;
        }
        replace(&mut self.peer_clients.lock().unwrap(), host_id, clients)
    }

    pub fn peer_clients_for(&self, host_id: &str) -> Vec<Device> {
        self.peer_clients.lock().unwrap().get(host_id).cloned().unwrap_or_default()
    }

    /// Keep what a host says it runs on. One that does not say leaves what is known.
    pub fn record_peer_machine(&self, host_id: &str, machine: Option<MachineKind>) -> bool {
        machine.is_some_and(|machine| self.peer_machines.lock().unwrap().insert(host_id.to_string(), machine) != Some(machine))
    }

    pub fn peer_machine(&self, host_id: &str) -> Option<MachineKind> {
        self.peer_machines.lock().unwrap().get(host_id).copied()
    }

    pub fn record_peer_threads(&self, host_id: &str, threads: Vec<ThreadSummary>) -> bool {
        replace(&mut self.peer_threads.lock().unwrap(), host_id, threads)
    }

    pub fn peer_threads_for(&self, host_id: &str) -> Vec<ThreadSummary> {
        self.peer_threads.lock().unwrap().get(host_id).cloned().unwrap_or_default()
    }

    pub fn remove_discovered_peer(&self, host_id: &str) {
        self.discovered_peers.lock().unwrap().remove(host_id);
    }

    pub fn descriptor(&self) -> HostDescriptor {
        HostDescriptor {
            environment_id: self.environment_id.clone(),
            host_name: self.host_name.clone(),
            address: self.pair_address(),
            protocol_version: PROTOCOL_VERSION,
            version: env!("CARGO_PKG_VERSION").into(),
            capabilities: CAPABILITIES.iter().copied().map(str::to_string).collect(),
            pairing_open: self.auth.pairing_open(),
            machine: Some(self.machine),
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
        let _ = self.events.send(Published { thread: None, socket: None, event, native_only: false });
    }

    pub fn publish_thread(&self, event: Event, thread: &str) {
        let _ = self.events.send(Published { thread: Some(thread.to_string()), socket: None, event, native_only: false });
    }

    /// Publish to the socket that owns what the event is about, or to every socket when none does (a host job's).
    pub fn publish_to(&self, event: Event, socket: Option<&str>) {
        let _ = self.events.send(Published { thread: None, socket: socket.map(String::from), event, native_only: false });
    }

    // ---- settings -----------------------------------------------------------------------------------------------

    /// The environment settings, in the legacy `Settings` shape the harness adapters read.
    pub fn settings(&self) -> crate::store::Settings {
        self.stored_settings().settings
    }

    fn stored_settings(&self) -> crate::store::StoredSettings {
        crate::store::StoredSettings::read(self.db.setting("environment", "settings"))
    }

    pub fn settings_value(&self) -> Value {
        let mut value = serde_json::to_value(self.settings()).unwrap_or(Value::Null);
        // The client's own keys live beside the adapter's.
        if let (Some(object), Some(Value::Object(extra))) = (value.as_object_mut(), self.db.setting("environment", "client")) {
            object.insert("client".into(), Value::Object(extra));
        }
        value
    }

    /// Apply one or more dot-paths to settings atomically under `settings_lock`.
    /// When `record_sync` is true, records LWW sync timestamps for shared paths under the same lock.
    fn apply_setting_updates(&self, updates: &[(&str, &Value)], record_sync: bool) -> Result<(), String> {
        if updates.is_empty() {
            return Ok(());
        }
        let _guard = self.settings_lock.lock().unwrap();
        self.apply_setting_updates_locked(updates, record_sync)
    }

    /// Inner settings writer; caller must hold `self.settings_lock`.
    pub(super) fn apply_setting_updates_locked(&self, updates: &[(&str, &Value)], record_sync: bool) -> Result<(), String> {
        if updates.is_empty() {
            return Ok(());
        }
        let mut client: Option<Value> = None;
        let mut current: Option<Value> = None;
        let mut changed_keys = Vec::new();
        for (path, value) in updates {
            if let Some(rest) = path.strip_prefix("client.") {
                let target = client.get_or_insert_with(|| self.db.setting("environment", "client").unwrap_or_else(|| json!({})));
                set_path(target, rest, (*value).clone());
            } else {
                // From the saved value, never from defaults: a key this build cannot read is still written back.
                let target = current.get_or_insert_with(|| self.stored_settings().to_value());
                set_path(target, path, (*value).clone());
                changed_keys.push(path.split('.').next().unwrap_or(path));
            }
        }
        if let Some(current) = current {
            let stored = crate::store::StoredSettings::read(Some(current));
            if let Some(key) = changed_keys.iter().find(|key| stored.unreadable.contains_key(**key)) {
                let alone = json!({ *key: stored.unreadable[*key] });
                let why = serde_json::from_value::<crate::store::Settings>(alone).err().map_or_else(|| "it is an older name of a setting that has a value.".into(), |e| e.to_string());
                return Err(format!("That setting is not valid: {why}"));
            }
            let wake_lock = stored.settings.wake_lock;
            self.db.set_setting("environment", "settings", &stored.to_value());
            self.sync_wake_lock(wake_lock);
        }
        if let Some(client) = client {
            self.db.set_setting("environment", "client", &client);
        }
        if record_sync {
            for (path, value) in updates {
                peers::record_setting_change(self, path, value);
            }
        }
        self.publish(Event::Settings { settings: self.settings_value() });
        Ok(())
    }

    /// Set one dot-path in the settings without touching sync timestamps (used when applying synced peer updates).
    pub fn apply_synced_setting(&self, path: &str, value: Value) -> Result<(), String> {
        self.apply_setting_updates(&[(path, &value)], false)
    }

    /// Set one dot-path in the settings, record its sync timestamp if shared, and publish the result. A path under
    /// `client.` is stored as given; anything else must still decode as `Settings`.
    pub fn set_setting(&self, path: &str, value: Value) -> Result<(), String> {
        self.apply_setting_updates(&[(path, &value)], true)
    }

    /// Set several dot-paths in one atomic write, publishing a single `Event::Settings` with the final state.
    pub fn set_settings(&self, updates: &[(String, Value)]) -> Result<(), String> {
        let refs: Vec<(&str, &Value)> = updates.iter().map(|(p, v)| (p.as_str(), v)).collect();
        self.apply_setting_updates(&refs, true)
    }

    /// Read the settings, change them and save what changed, one such edit at a time: agents report their models at the
    /// same moment as a rule, into the same maps, and each would otherwise put back what the other had not seen yet.
    pub fn edit_settings(&self, change: impl FnOnce(&mut crate::store::Settings)) -> Result<(), String> {
        let _editing = self.settings_edits.lock().unwrap();
        let before = self.settings();
        let mut after = before.clone();
        change(&mut after);
        self.save_settings(&before, &after)
    }

    /// Write what changed between two settings values, one top-level key at a time, through `set_setting`, which
    /// re-reads and validates the whole object and stays the one writer. A key `probe_harnesses` reads refreshes the
    /// harness list too, so every client's harness menu and model picker follow the write.
    pub fn save_settings(&self, before: &crate::store::Settings, after: &crate::store::Settings) -> Result<(), String> {
        let before = serde_json::to_value(before).map_err(|e| e.to_string())?;
        let after = serde_json::to_value(after).map_err(|e| e.to_string())?;
        let (Some(before), Some(after)) = (before.as_object(), after.as_object()) else {
            return Err("The settings are not an object.".into());
        };
        for (key, value) in after {
            if before.get(key) == Some(value) {
                continue;
            }
            self.set_setting(key, value.clone())?;
            if changes_harnesses(key) {
                self.refresh_harnesses();
            }
        }
        Ok(())
    }

    /// Register the sign-in entry before saving so a failed registration leaves the switch unchanged.
    pub fn sync_autostart(&self, updates: &[(String, Value)]) -> Result<(), String> {
        for (path, value) in updates {
            if path == "start_on_login" && let Some(on) = value.as_bool() && on != self.settings().start_on_login {
                crate::autostart::set(on)?;
            }
        }
        Ok(())
    }

    /// Acquire or release the OS idle-sleep lock to match `settings.wake_lock`.
    pub fn sync_wake_lock(&self, enabled: bool) {
        if std::env::var_os("M4CODE_ACP_SERVER").is_some() || cfg!(test) {
            return;
        }
        let mut slot = self.wake_lock.lock().unwrap();
        if enabled {
            if slot.is_none() {
                *slot = crate::platform::WakeLock::prevent_sleep();
            }
        } else {
            *slot = None;
        }
    }

    // ---- threads ------------------------------------------------------------------------------------------------

    /// Merge live in-memory fields (like the active running step) into a `ThreadSummary` read from SQLite.
    pub fn decorate_summary(&self, mut thread: ThreadSummary) -> ThreadSummary {
        thread.current_step = self.current_steps.lock().unwrap().get(&thread.id).cloned();
        if thread.status == ThreadStatus::Limited {
            thread.limit_resets_at = self.db.limit_reset(&thread.id);
            thread.resumes = workers::jobs::resumes(self, &thread);
        }
        thread
    }

    pub fn decorate_summaries(&self, threads: Vec<ThreadSummary>) -> Vec<ThreadSummary> {
        threads.into_iter().map(|thread| self.decorate_summary(thread)).collect()
    }

    /// Update the live running step label for a thread, publishing its row only when the label actually changes.
    pub fn set_current_step(&self, id: &str, step: Option<String>) {
        let changed = {
            let mut steps = self.current_steps.lock().unwrap();
            match step {
                Some(next) if steps.get(id).map(String::as_str) != Some(next.as_str()) => {
                    steps.insert(id.to_string(), next);
                    true
                }
                None if steps.remove(id).is_some() => true,
                _ => false,
            }
        };
        if changed {
            self.publish_row(id);
        }
    }

    /// Publish a thread's row as it now reads in the store, after a targeted write: what a client sees was read
    /// back, not remembered from before another writer's change.
    pub fn publish_row(&self, id: &str) -> Option<ThreadSummary> {
        let thread = self.decorate_summary(self.db.thread(id)?);
        self.publish_new(&thread);
        Some(thread)
    }

    /// Publish a thread that was just added, as it was given.
    pub(crate) fn publish_new(&self, thread: &ThreadSummary) {
        self.publish(Event::Thread { seq: self.next_seq(), thread: thread.clone() });
    }

    /// Entries at the end of a conversation no actor holds.
    pub(crate) fn append_entries(&self, id: &str, added: Vec<Entry>) {
        let start = self.db.entries(id).len();
        let changed: Vec<_> = added.iter().enumerate().map(|(at, entry)| (start + at, entry)).collect();
        self.db.save_entries(id, &changed, start + added.len());
        for (index, entry) in changed {
            self.publish_thread(Event::Entry { thread_id: id.to_string(), index: index as u32, entry: entry.clone(), origin: None }, id);
        }
    }

    /// A line in the conversation, through the actor when one runs so its entry list stays in sync.
    pub(crate) fn add_notice(&self, id: &str, text: String) {
        match self.running_session(id) {
            Some(session) => {
                session.send(session::Command::Notice(text));
            }
            None => self.append_entries(id, vec![Entry::notice(text, false)]),
        }
    }

    pub fn live_state(&self, id: &str) -> ThreadState {
        let mut state = self.live.lock().unwrap().get(id).cloned().unwrap_or_else(|| ThreadState {
            queued: self.db.queued(id),
            checkpoints: self.db.checkpoints(id),
            turns: self.db.turn_spans(id),
            ..Default::default()
        });
        state.attached_github = self.db.attached_github(id);
        state.linked_sessions = self.db.linked_sessions(id);
        state
    }

    pub fn set_live_state(&self, id: &str, state: ThreadState) {
        self.live.lock().unwrap().insert(id.to_string(), state);
    }

    /// Record or clear the session actor's estimated prompt-cache expiry deadline (unix ms).
    pub fn set_cache_deadline(&self, id: &str, deadline: Option<i64>) {
        let mut map = self.cache_deadlines.lock().unwrap();
        match deadline {
            Some(at) => { map.insert(id.to_string(), at); }
            None => { map.remove(id); }
        }
    }

    pub fn cache_deadline(&self, id: &str) -> Option<i64> {
        self.cache_deadlines.lock().unwrap().get(id).copied()
    }

    /// Whether the session's estimated prompt-cache deadline is known to have expired.
    pub fn is_cache_cold(&self, id: &str) -> bool {
        self.cache_deadline(id).is_some_and(|at| now_ms() >= at)
    }

    pub fn attach_github(&self, id: &str, item: &AttachedGithub) -> bool {
        self.attached_changed(self.db.attach_github(id, item), &[id])
    }

    pub fn detach_github(&self, id: &str, repo: Option<&str>, pull: bool, number: u32) -> bool {
        self.attached_changed(self.db.detach_github(id, repo, pull, number), &[id])
    }

    pub fn set_github_status(&self, id: &str, repo: Option<&str>, pull: bool, number: u32, title: &str, state: GithubState) -> bool {
        self.attached_changed(self.db.set_github_status(id, repo, pull, number, title, state), &[id])
    }

    fn attached_changed(&self, changed: bool, ids: &[&str]) -> bool {
        if changed {
            ids.iter().for_each(|id| self.publish_attached_state(id));
        }
        changed
    }

    pub fn link_sessions(&self, a: &str, b: &str) -> bool {
        if a == b || self.db.thread(a).is_none() || self.db.thread(b).is_none() {
            return false;
        }
        self.attached_changed(self.db.link_sessions(a, b), &[a, b])
    }

    pub fn unlink_sessions(&self, a: &str, b: &str) -> bool {
        self.attached_changed(self.db.unlink_sessions(a, b), &[a, b])
    }

    pub(crate) fn publish_attached_state(&self, id: &str) {
        let state = self.live_state(id);
        {
            let mut live = self.live.lock().unwrap();
            if let Some(entry) = live.get_mut(id) {
                entry.attached_github = state.attached_github.clone();
                entry.linked_sessions = state.linked_sessions.clone();
            }
        }
        self.publish_thread(Event::State { thread_id: id.to_string(), state }, id);
    }

    /// The thread's session actor, started when there is none.
    pub fn session(self: &Arc<Self>, id: &str) -> session::Handle {
        let mut sessions = self.sessions.lock().unwrap();
        sessions.entry(id.to_string()).or_insert_with(|| session::spawn(self.clone(), id.to_string(), false)).clone()
    }

    /// Start a closed session's agent because a message is being written to it, so the message does not wait for the
    /// agent to load. One nothing is sent to is stopped again after `WARM_FOR`.
    pub fn warm(self: &Arc<Self>, thread: &ThreadSummary) {
        if thread.status != ThreadStatus::Stopped || thread.closed_at.is_some() || thread.native || session::queue_stopped(self, &thread.id) {
            return;
        }
        let handle = {
            let mut sessions = self.sessions.lock().unwrap();
            if sessions.contains_key(&thread.id) {
                return;
            }
            let handle = session::spawn(self.clone(), thread.id.clone(), true);
            sessions.insert(thread.id.clone(), handle.clone());
            handle
        };
        let (host, id, since) = (Arc::downgrade(self), thread.id.clone(), thread.last_activity);
        tokio::spawn(async move {
            tokio::time::sleep(WARM_FOR).await;
            let unused = host.upgrade().and_then(|host| host.db.thread(&id)).is_some_and(|thread| thread.last_activity == since);
            if unused {
                handle.stop_if_idle().await;
            }
        });
    }

    /// Hand `command` to the thread's session, started when there is none. An actor that lets go of the thread in
    /// between refuses it, and the next one takes it.
    pub(crate) fn tell(self: &Arc<Self>, id: &str, mut command: session::Command) {
        while let Err(refused) = self.session(id).offer(command) {
            if self.db.thread(id).is_none() {
                return;
            }
            command = *refused;
            // An actor lets go of its thread as it closes; one whose task died instead is still in the map.
            self.sessions.lock().unwrap().retain(|key, handle| key != id || !handle.is_closed());
        }
    }

    /// Send a message to the thread's session.
    pub(crate) fn deliver(self: &Arc<Self>, id: &str, message: QueuedMessage, steer: bool) {
        self.tell(id, session::Command::Send(message, steer));
    }

    /// Forget a session whose actor is ending. `last` closes its channel and keeps what was still in it, while no
    /// caller can be handed this actor or start the next one.
    pub(crate) fn retire_session<R>(&self, id: &str, last: impl FnOnce() -> R) -> R {
        let mut sessions = self.sessions.lock().unwrap();
        let result = last();
        sessions.remove(id);
        self.live.lock().unwrap().remove(id);
        result
    }

    pub fn running_session(&self, id: &str) -> Option<session::Handle> {
        self.sessions.lock().unwrap().get(id).cloned()
    }

    /// Hand `command` to the thread's session only if one runs. Whether it took it.
    pub(crate) fn tell_running(&self, id: &str, command: session::Command) -> bool {
        self.running_session(id).is_some_and(|session| session.send(command))
    }

    pub fn forget_session(&self, id: &str) {
        self.sessions.lock().unwrap().remove(id);
        self.live.lock().unwrap().remove(id);
        self.set_current_step(id, None);
    }

    pub fn running_count(&self) -> usize {
        self.db.threads().iter().filter(|t| t.status.busy()).count()
    }

    pub async fn wait_for_desktop_update(&self) {
        self.update_exit.get_or_init(Default::default).notified().await;
    }

    /// Check the actor as well as the saved status. A send or approval can race the restart click.
    pub async fn prepare_update(&self) -> Result<(), &'static str> {
        if self.running_count() != 0 || self.terminals.has_sessions() {
            return Err(UPDATE_BUSY);
        }
        let actors: Vec<_> = self.sessions.lock().unwrap().values().cloned().collect();
        let idle = futures::future::join_all(actors.iter().map(session::Handle::stop_if_idle));
        let stopped = tokio::time::timeout(std::time::Duration::from_secs(5), idle).await.map_err(|_| UPDATE_BUSY)?;
        if stopped.contains(&false) || !self.sessions.lock().unwrap().is_empty() || self.running_count() != 0 || self.terminals.has_sessions() {
            return Err(UPDATE_BUSY);
        }
        Ok(())
    }

    /// Every thread with an actor, whether or not it is mid-turn.
    pub fn session_ids(&self) -> Vec<String> {
        self.sessions.lock().unwrap().keys().cloned().collect()
    }

    /// Stop these sessions and wait, with one deadline for all of them, until each actor has saved its work and let go
    /// of its thread. False when one is still writing after `total`, which means whatever deletes or replaces the rows
    /// must not go ahead yet.
    pub async fn stop_sessions(&self, ids: &[String], total: std::time::Duration) -> bool {
        let stopping: Vec<tokio::sync::oneshot::Receiver<()>> =
            ids.iter().filter_map(|id| self.running_session(id)).map(|handle| handle.stop()).collect();
        let saved = async {
            for receiver in stopping {
                // A dropped sender means the actor ended without a word, which is still "gone".
                let _ = receiver.await;
            }
        };
        tokio::time::timeout(total, saved).await.is_ok()
    }

    /// Stop one thread's session and wait for its actor to finish saving.
    pub async fn stop_session(&self, id: &str, wait: std::time::Duration) -> bool {
        let ids = [id.to_string()];
        self.stop_sessions(&ids, wait).await
    }

    pub fn stop_all(&self) {
        for handle in self.sessions.lock().unwrap().values() {
            handle.send(session::Command::Stop(None));
        }
    }

    /// Stop every session and wait up to `total` for the actors to finish saving, so a host on its way out leaves rows
    /// that say what happened rather than a turn that looks running forever.
    pub async fn stop_all_and_wait(&self, total: std::time::Duration) {
        let ids = self.session_ids();
        self.stop_sessions(&ids, total).await;
    }

    /// Name a thread from its first prompt: a short cut at once, then the cheapest model's title when one answers (D48).
    pub fn maybe_title(self: &Arc<Self>, id: &str, prompt: &str) {
        if !self.titled.lock().unwrap().insert(id.to_string()) {
            return;
        }
        let Some(thread) = self.db.thread(id) else { return };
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
        // Only while the thread is still unnamed: a rename that arrived first wins.
        if !self.db.set_title_if(id, "New session", &short) {
            return;
        }
        self.publish_row(id);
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
                TITLE_SYSTEM,
                &prompt,
                timeout,
            ).await;
            if let Ok(raw) = generated
                && let Some(title) = clean_generated_title(&raw)
                && host.db.set_title_if(&id, &short, &title)
            {
                host.publish_row(&id);
            }
        });
    }

    /// Generate a fresh title from the session's conversation and apply it.
    pub async fn regenerate_title(self: &Arc<Self>, id: &str) -> Result<String, RpcError> {
        let Some(thread) = self.db.thread(id) else {
            return Err(RpcError::new(ErrorCode::NotFound, "No such session."));
        };
        let original_title = thread.title;
        let entries = self.db.entries(id);
        let excerpt = title_excerpt(&entries);
        if excerpt.is_empty() {
            return Err(RpcError::new(ErrorCode::BadRequest, "This session has no messages to title yet."));
        }
        let settings = self.settings();
        let Some(model) = workers::side_job_model(&settings) else {
            return Err(RpcError::new(ErrorCode::BadRequest, "No model is available to generate a title."));
        };
        let timeout = tokio::time::sleep(std::time::Duration::from_secs(45));
        let raw = crate::harness::text_generation::complete(&model, vec![], TITLE_SYSTEM, &excerpt, timeout)
            .await
            .map_err(|err| RpcError::new(ErrorCode::Failed, err))?;
        let Some(title) = clean_generated_title(&raw) else {
            return Err(RpcError::new(ErrorCode::Failed, "The model returned an empty title."));
        };
        if !self.db.set_title_if(id, &original_title, &title) {
            return match self.db.thread(id) {
                Some(current) => Ok(current.title),
                None => Err(RpcError::new(ErrorCode::NotFound, "No such session.")),
            };
        }
        self.publish_row(id);
        self.tell_running(id, session::Command::Rename(title.clone()));
        Ok(title)
    }

    pub fn notify(self: &Arc<Self>, thread_id: Option<&str>, title: &str, body: &str, kind: NotifyKind) {
        // The Notifications page decides which kinds leave the host at all: a switch that is off sends nothing.
        let settings = self.settings();
        let wanted = match kind {
            NotifyKind::Finished => settings.notify_finished,
            NotifyKind::NeedsYou => settings.notify_needs_you,
            NotifyKind::Failed => settings.notify_failed,
            NotifyKind::Limited => settings.notify_limited,
            NotifyKind::Info => true,
        };
        // Only a top-level session's news reaches the user. Subagents, context scouts, diff reviews, advisors and side
        // chats report to the session that started them (a blocked subagent tells its parent), which notifies itself.
        let child = || thread_id.and_then(|id| self.db.thread(id)).is_some_and(|thread| thread.parent_id.is_some());
        if !wanted || child() {
            return;
        }
        // Decide once for both delivery paths. The native shell handles its own focus and notification policy.
        let native_only = kind != NotifyKind::Info && !self.visible_connections.lock().unwrap().is_empty();
        let event = Event::Notify { thread_id: thread_id.map(String::from), title: title.into(), body: body.into(), kind };
        let _ = self.events.send(Published { thread: None, socket: None, event, native_only });
        if !native_only && kind != NotifyKind::Info {
            push::deliver(self, thread_id, title, body, kind);
        }
    }

    // ---- attachments --------------------------------------------------------------------------------------------

    /// Refuse a message that names an attachment this host does not have (uploaded to another device, or expired in
    /// an old draft), so it is never sent without what the user attached to it.
    pub fn check_attachments(&self, ids: &[String]) -> Result<(), RpcError> {
        let missing = ids.iter().any(|id| self.db.attachment_sha(id).is_none_or(|sha| !self.blob_path(&sha).is_file()));
        if missing {
            return Err(RpcError::new(ErrorCode::NotFound, "An attachment is no longer available on this device. Remove it and attach it again."));
        }
        Ok(())
    }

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

    /// Non-blocking harness list for `host.hello`: returns the cached probe when ready, or builds the list without
    /// spawning login shells to look up missing binaries and warms the real probe in the background.
    pub fn harnesses_for_hello(self: &Arc<Self>) -> Vec<HarnessInfo> {
        let cached = self.harnesses.lock().unwrap().clone();
        if !cached.is_empty() {
            return cached;
        }
        let host = self.clone();
        std::thread::spawn(move || host.refresh_harnesses());
        self.build_harnesses(false)
    }

    /// What each harness can do and why one cannot run, in words (`harness.doctor`).
    pub fn probe_harnesses(&self) -> Vec<HarnessInfo> {
        self.build_harnesses(true)
    }

    fn build_harnesses(&self, probe_servers: bool) -> Vec<HarnessInfo> {
        let settings = self.settings();
        let enabled = settings.enabled_harnesses_list();
        crate::harness::Harness::registered().map(|harness| {
            let adapter = harness.adapter();
            let problem = if !probe_servers || has_fake_agent() {
                self.lookup_errors.lock().unwrap().get(&harness).cloned()
            } else {
                (adapter.server)().err().or_else(|| self.lookup_errors.lock().unwrap().get(&harness).cloned())
            };
            // Only expose models once the adapter initialized without a problem; never fall back to built-in placeholders.
            // A catalog saved before `default` was left out of it may still hold that entry.
            let models: Vec<ModelInfo> = if problem.is_some() {
                Vec::new()
            } else {
                settings.aggregated_models_for(&[harness]).into_iter()
                    .filter(|m| m.id != "default")
                    .map(|m| ModelInfo { efforts: settings.harness_models(harness).iter().find(|model| model.id == m.id).and_then(|model| model.efforts.clone()), id: m.id, name: m.name })
                    .collect()
            };
            let modes = settings.harness_modes.get(harness.key()).cloned().unwrap_or_default();
            let commands = settings.harness_commands.get(harness.key()).cloned().unwrap_or_default();
            let permissions = crate::harness::permission::offered(harness, &modes);
            let caps = &adapter.capabilities;
            let capabilities = crate::harness::capabilities::Group::ALL
                .into_iter()
                .filter(|group| caps.fact(*group).declared().allowed())
                .map(|group| group.id().to_string())
                .collect();
            HarnessInfo {
                harness,
                name: adapter.name.into(),
                enabled: enabled.contains(&harness),
                problem,
                models,
                efforts: crate::harness::defaults::Effort::ALL.to_vec(),
                permissions,
                capabilities,
                steering: adapter.steering,
                steering_interrupts_tools: adapter.steering_interrupts_tools,
                steering_accepts_attachments: adapter.steering_accepts_attachments,
                steering_reason: adapter.steering_reason.map(String::from),
                commands,
            }
        }).collect()
    }

    /// Ask each enabled harness's adapter for the models and permission modes it offers this account, in the
    /// background, as the old app did at start: a session reports its catalog only once one runs, and the model
    /// picker and the harness page need it before that.
    pub fn refresh_models(self: &Arc<Self>) {
        let settings = self.settings();
        for harness in settings.enabled_harnesses_list() {
            self.refresh_harness_models(harness, 0);
        }
    }

    fn refresh_harness_models(self: &Arc<Self>, harness: crate::harness::Harness, attempt: u32) {
        if !self.probing.lock().unwrap().insert(harness) {
            return;
        }
        let override_server = has_fake_agent();
        let configured = self.settings().executable_path(harness).map(Path::to_path_buf);
        let runtime = tokio::runtime::Handle::try_current().ok();
        let host = self.clone();
        std::thread::spawn(move || {
            let adapter = harness.adapter();
            let found = {
                let _probe = crate::harness::runner::probe_lock(harness).lock().unwrap_or_else(|e| e.into_inner());
                if override_server {
                    crate::harness::probe(harness, &host.data, &[])
                } else {
                    (adapter.probe_env)((adapter.discover)(configured.as_deref()).as_deref())
                        .and_then(|env| crate::harness::probe(harness, &host.data, &env))
                }
            };
            host.probing.lock().unwrap().remove(&harness);
            match found {
                Ok(catalog) => {
                    host.lookup_errors.lock().unwrap().remove(&harness);
                    let saved = host.edit_settings(|settings| {
                        settings.set_harness_models(harness, catalog.models);
                        settings.set_harness_modes(harness, catalog.modes);
                    });
                    if let Err(why) = saved {
                        tracing::warn!(harness = harness.key(), %why, "the models a harness listed were not saved");
                    }
                }
                Err(why) => {
                    tracing::warn!(harness = harness.key(), %why, attempt, "a harness did not list its models");
                    host.lookup_errors.lock().unwrap().insert(harness, why);
                    // Retry transient boot/network/refresh failures with bounded backoff so a single hiccup does not
                    // leave the harness stuck without models until a manual recheck.
                    const MAX_MODEL_RETRIES: u32 = 4;
                    if !override_server
                        && attempt < MAX_MODEL_RETRIES
                        && let Some(rt) = runtime
                        && host.retry_scheduled.lock().unwrap().insert(harness)
                    {
                        let delay = std::time::Duration::from_secs(15 * (1u64 << attempt));
                        let weak = Arc::downgrade(&host);
                        rt.spawn(async move {
                            tokio::time::sleep(delay).await;
                            let Some(retry_host) = weak.upgrade() else { return };
                            retry_host.retry_scheduled.lock().unwrap().remove(&harness);
                            let still_failing = retry_host.lookup_errors.lock().unwrap().contains_key(&harness);
                            let still_enabled = retry_host.settings().enabled_harnesses_list().contains(&harness);
                            if still_failing && still_enabled {
                                retry_host.refresh_harness_models(harness, attempt + 1);
                            }
                        });
                    }
                }
            }
            host.refresh_harnesses();
        });
    }

    pub fn refresh_harnesses(&self) {
        let fresh = self.probe_harnesses();
        *self.harnesses.lock().unwrap() = fresh.clone();
        self.publish(Event::Harnesses { harnesses: fresh });
    }

    /// Models from enabled harnesses that have initialized without a problem.
    pub fn available_models(&self) -> Vec<crate::harness::CatalogModel> {
        let ready: Vec<_> = self.harnesses().into_iter()
            .filter(|info| info.enabled && info.problem.is_none())
            .map(|info| info.harness)
            .collect();
        self.settings().aggregated_models_for(&ready)
    }

    /// A client's path, resolved. Links and `..` are followed first, so a path cannot pass the guard as one folder and
    /// then be used as another. A path that does not exist yet is resolved through the folder it would land in.
    pub fn resolve_path(&self, path: &Path) -> Option<PathBuf> {
        let asked = std::path::absolute(path).ok()?;
        match dunce::canonicalize(&asked) {
            Ok(path) => Some(path),
            Err(_) => {
                let folder = dunce::canonicalize(asked.parent()?).ok()?;
                Some(folder.join(asked.file_name()?))
            }
        }
    }

    /// Paths a client may read or write: under a project, the user's home, or the host's data folder. Both sides are
    /// resolved, because a root stored through a link only matches once both are canonical.
    pub fn allowed_path(&self, path: &Path) -> bool {
        let Some(path) = self.resolve_path(path) else { return false };
        let roots = std::iter::once(self.data.clone())
            .chain(Some(crate::datadir::data_dir()).filter(|dir| !dir.as_os_str().is_empty()))
            .chain(directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()))
            .chain(self.db.projects().into_iter().map(|project| PathBuf::from(project.path)));
        roots.filter_map(|root| dunce::canonicalize(root).ok()).any(|root| crate::platform::is_same_or_under(&path, &root))
    }

    /// A folder a client wants to work in, resolved: it must exist, be a folder, and be neither a filesystem root, the
    /// home folder itself nor one of the machine's system folders. `anywhere` (the `orchestrate` scope, or a call the
    /// host makes itself) lifts the second test, not the first, since a folder outside home becomes a trusted project.
    pub fn workspace(&self, raw: &str, anywhere: bool) -> Result<PathBuf, (ErrorCode, String)> {
        let path = self.resolve_path(Path::new(raw)).ok_or_else(|| (ErrorCode::NotFound, format!("{raw} does not exist.")))?;
        if !path.is_dir() {
            return Err((ErrorCode::NotFound, format!("{} is not a folder.", path.display())));
        }
        if reserved_folder(&path) {
            return Err((ErrorCode::BadRequest, format!("{} is a system folder, not a project.", path.display())));
        }
        if !anywhere && !self.allowed_path(&path) {
            return Err((ErrorCode::Forbidden, format!("{} is outside the folders this host may work in.", path.display())));
        }
        Ok(path)
    }
}

/// Folders that are never a project: a filesystem root, the home folder itself, and the system folders that hold the
/// machine's own programs and settings. `path` is resolved already, so the roots are resolved too: `/var` is a link to
/// `/private/var` on macOS.
fn reserved_folder(path: &Path) -> bool {
    if path.parent().is_none() {
        return true;
    }
    if home_folder().is_some_and(|home| crate::platform::path_key(path) == crate::platform::path_key(&home)) {
        return true;
    }
    SYSTEM_FOLDERS.iter().filter_map(|root| dunce::canonicalize(root).ok()).any(|root| crate::platform::is_same_or_under(path, &root))
}

fn home_folder() -> Option<PathBuf> {
    let home = directories::BaseDirs::new()?.home_dir().to_path_buf();
    Some(dunce::canonicalize(&home).unwrap_or(home))
}

#[cfg(unix)]
const SYSTEM_FOLDERS: &[&str] = &["/bin", "/boot", "/dev", "/etc", "/lib", "/proc", "/sbin", "/sys", "/usr"];
#[cfg(windows)]
const SYSTEM_FOLDERS: &[&str] = &["C:/Program Files", "C:/Program Files (x86)", "C:/ProgramData", "C:/Windows"];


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
        status: ThreadStatus::Stopped,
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
        let data = value("--data").map(PathBuf::from).unwrap_or_else(crate::datadir::app_data_dir);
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

/// Write the advert. The temporary file is created 0600, so the token is never readable by another user of the machine,
/// not even for the moment between writing and a `chmod` after the rename.
fn write_advert(path: &Path, text: &str) -> std::io::Result<()> {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("host.json");
    let tmp = path.with_file_name(format!(".{name}.{}.tmp", uuid::Uuid::new_v4()));
    let write = |tmp: &Path| -> std::io::Result<()> {
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(tmp)?;
            file.write_all(text.as_bytes())?;
            file.sync_all()
        }
        #[cfg(not(unix))]
        {
            std::fs::write(tmp, text)
        }
    };
    write(&tmp)?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

pub fn read_advert(data: &Path) -> Option<(String, String)> {
    let text = std::fs::read_to_string(advert_path(data)).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    Some((value["url"].as_str()?.to_string(), value["token"].as_str()?.to_string()))
}

/// Called only after the installed desktop has verified the download and the user chose Restart.
/// The lock, not the HTTP response, proves the old host released the folder. Keep it through installation.
pub fn release_for_update(data: &Path, url: &str, token: &str) -> Result<std::fs::File, String> {
    use std::time::Duration;
    let lock = |wait| crate::datadir::lock(data, wait).map_err(|e| e.to_string());
    if let Some(file) = lock(Duration::ZERO)? {
        return Ok(file);
    }
    let addr = url.strip_prefix("ws://").and_then(|s| s.strip_suffix("/ws"))
        .and_then(|s| s.parse::<std::net::SocketAddr>().ok()).filter(|a| a.ip().is_loopback())
        .ok_or("Stop the separately bound m4code host before updating.")?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None).max_redirects(0).http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(8))).build().into();
    let result = agent.post(format!("http://{addr}/desktop-update"))
        .header("Authorization", format!("Bearer {token}")).send_empty();
    // A successful shutdown can close the socket before its response arrives.
    if let Ok(response) = result {
        match response.status().as_u16() {
            204 => {}
            409 => return Err(UPDATE_BUSY.into()),
            _ => return Err("Stop the older background host, then choose Restart and update again.".into()),
        }
    }
    lock(Duration::from_secs(5))?.ok_or_else(|| "The background host is still running. Stop it and try again.".into())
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
        // Without the lock a second host would race this one on the store and the request files: refuse to start.
        Err(why) => return Err(format!("Could not take {} for this m4code: {why}", options.data.display())),
    };
    let host = Host::open(options.data.clone())?;
    let (bound, server) = server::serve(host.clone(), options.bind, options.allow_any_bind).await?;
    *host.listen_addr.lock().unwrap() = Some(bound.addr);
    *host.remote_addr.lock().unwrap() = bound.remote_addr;
    if bound.addr.ip().is_loopback() && host.settings().tailscale_serve {
        // HTTPS Serve is skipped in fake-agent demos, so they never repoint the machine's tailnet address.
        let https = std::env::var_os("M4CODE_ACP_SERVER").is_none();
        tokio::spawn(expose_on_tailnet(host.clone(), bound.addr.port(), https));
    }
    let advert = json!({"url": format!("ws://{}/ws", bound.addr), "http": format!("http://{}", bound.addr), "token": host.auth.bootstrap(), "pid": std::process::id()});
    let path = advert_path(&options.data);
    if let Err(why) = write_advert(&path, &advert.to_string()) {
        tracing::warn!(%why, "could not advertise this host");
    }
    workers::start(host.clone());
    bridge::start(host.clone());
    attached::start(host.clone());
    watch::start(host.clone());
    usage::start(host.clone());
    peers::start(host.clone());
    let lsp_host = host.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(60));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            lsp_host.language_servers.pool.reap_idle(lsp::pool::IDLE_TTL).await;
        }
    });
    let warm = host.clone();
    std::thread::spawn(move || warm.refresh_harnesses());
    host.refresh_models();
    // Deliver any messages that were queued before the previous host stopped, once each. Not what the user stopped.
    for thread in host.db.threads() {
        if !session::queue_stopped(&host, &thread.id) && !host.db.queued(&thread.id).is_empty() {
            host.session(&thread.id);
        }
    }
    host.sync_wake_lock(host.settings().wake_lock);
    // Point the sign-in entry at this binary again, in case the app moved since it was registered.
    if host.settings().start_on_login {
        std::thread::spawn(|| {
            if let Err(why) = crate::autostart::set(true) {
                tracing::warn!("could not refresh the sign-in entry: {why}");
            }
        });
    }
    Ok(Launch::Started(Started { host, addr: bound.addr, server, _lock: lock }))
}

/// How often a loopback host looks for Tailscale again until it is on the tailnet.
const TAILNET_RETRY: std::time::Duration = std::time::Duration::from_secs(15);

/// Puts a loopback host on the tailnet: a listener on the Tailscale address and, with `https`, `tailscale serve` on
/// port 8734 (8735 for a dev build) so hosted web clients (including mobile Safari and Chrome) get a trusted
/// certificate. The host may start before the network is up, so it keeps looking until Tailscale connects
/// rather than checking once and staying off the tailnet until the next restart.
async fn expose_on_tailnet(host: Arc<Host>, local_port: u16, https: bool) {
    let (mut listening, mut serving) = (false, !https);
    while !(listening && serving) {
        let info = tokio::task::spawn_blocking(server::tailscale_info).await.unwrap_or_default();
        if !info.installed {
            return;
        }
        let mut moved = false;
        if info.connected {
            // A tailnet without an IPv4 address for this machine has nothing to bind; one that has it can still refuse a
            // bind for a moment while the interface comes up, so that is tried again.
            match info.ipv4.as_deref().and_then(|ip| ip.parse().ok()) {
                Some(ip) if !listening => match server::serve_tailnet(host.clone(), ip).await {
                    Ok(local) => {
                        *host.remote_addr.lock().unwrap() = Some(local);
                        (listening, moved) = (true, true);
                    }
                    Err(error) => tracing::debug!(%error, "could not bind Tailscale listener"),
                },
                Some(_) => {}
                None => listening = true,
            }
            // Without MagicDNS there is no name to serve HTTPS on.
            if !serving && info.dns_name.is_none() {
                serving = true;
            }
            if !serving && let Some(dns) = info.dns_name {
                // An error here is the tailnet's settings (HTTPS certificates off, say), which a retry will not change:
                // record it for Settings, where the user can enable Serve again once it is fixed.
                match tokio::task::spawn_blocking(move || server::enable_tailscale_https(local_port, &dns)).await {
                    Ok(Ok(url)) => {
                        tracing::info!(%url, "serving m4code over Tailscale HTTPS");
                        host.set_public_url(Some(url), None);
                        moved = true;
                    }
                    Ok(Err(err)) => {
                        tracing::debug!(%err, "could not enable Tailscale HTTPS serve");
                        host.set_public_url(None, Some(err));
                    }
                    Err(_) => {}
                }
                serving = true;
            }
        }
        if moved {
            // Peers recorded the address this host had until now, which they may not be able to reach.
            peers::schedule_push(host.clone());
        }
        if !(listening && serving) {
            tokio::time::sleep(TAILNET_RETRY).await;
        }
    }
}

/// The settings `probe_harnesses` reads: the harnesses on offer, their executable, their model catalogs and ticks,
/// and their permission modes. A write to one of them changes the harness list a client sees.
fn changes_harnesses(key: &str) -> bool {
    matches!(key, "enabled_harnesses" | "claude_path" | "claude_models" | "claude_picked" | "harness_modes" | "harness_commands" | "custom_subagents")
}

const TITLE_SYSTEM: &str = "Write a title of at most six words for the coding task below. Reply with the title only, no quotes, no trailing period.";

fn title_excerpt(entries: &[Entry]) -> String {
    let mut parts = Vec::new();
    let mut total = 0usize;
    for entry in entries {
        let line = match entry {
            Entry::User(text) if !text.trim().is_empty() => format!("User: {}", text.trim()),
            Entry::Agent(text) if !text.trim().is_empty() => format!("Assistant: {}", text.trim()),
            _ => continue,
        };
        let remaining = 2000usize.saturating_sub(total);
        if remaining == 0 {
            break;
        }
        let clipped: String = line.chars().take(remaining).collect();
        total += clipped.chars().count();
        parts.push(clipped);
    }
    if !parts.is_empty() {
        return parts.join("\n\n");
    }
    crate::harness::thread::transcript_of(entries, 0, 100).trim().chars().take(2000).collect()
}

fn clean_generated_title(raw: &str) -> Option<String> {
    let first_line = raw.lines().find(|line| !line.trim().is_empty())?;
    let trimmed = first_line
        .trim()
        .trim_matches(|c| matches!(c, '"' | '\'' | '“' | '”'))
        .trim()
        .trim_end_matches('.')
        .trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(120).collect())
}

#[cfg(test)]
pub(crate) fn path_under_home(path: &Path) -> bool {
    let resolved = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    home_folder().is_some_and(|home| crate::platform::is_same_or_under(&resolved, &home))
}

/// A harness that is on and has no problem, with these models by id and name.
#[cfg(test)]
pub(crate) fn listed_harness(key: &str, name: &str, models: &[(&str, &str)]) -> HarnessInfo {
    let models: Vec<Value> = models.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect();
    serde_json::from_value(json!({
        "harness": key, "name": name, "enabled": true, "problem": null, "models": models,
        "efforts": ["low", "medium", "high"], "permissions": ["read-only", "auto", "full-access"], "capabilities": [],
        "steering": "active", "steeringInterruptsTools": false, "steeringAcceptsAttachments": true, "commands": []
    }))
    .unwrap()
}

/// A host on a throwaway data folder, which goes with the first value.
#[cfg(test)]
pub(crate) fn test_host() -> (tempfile::TempDir, Arc<Host>) {
    let dir = tempfile::tempdir().unwrap();
    let host = Host::open(dir.path().to_path_buf()).unwrap();
    (dir, host)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_does_not_attach_to_the_parent_agents_host() {
        let (inherited, _) = crate::datadir::use_throwaway_folders();
        let options = Options::from_args(&["m4code".into()]).unwrap();
        assert_ne!(options.data, inherited, "a new app must not inherit its parent agent's host data folder");
        assert_eq!(options.data, crate::datadir::app_data_dir());
        assert_eq!(crate::datadir::data_dir(), inherited, "helpers still route to the parent host");
        let explicit = Options::from_args(&["m4code".into(), "--data".into(), inherited.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(explicit.data, inherited);
    }

    #[test]
    fn web_notices_wait_for_the_last_window_and_skip_child_threads() {
        let (_dir, host) = test_host();
        let mut events = host.subscribe();
        let mut child = new_thread("/tmp", None, crate::harness::Harness::Claude);
        child.parent_id = Some("parent".into());
        host.db.insert_thread(&child).unwrap();
        let mut scout = new_thread("/tmp", None, crate::harness::Harness::Claude);
        scout.parent_id = Some("parent".into());
        scout.side = true;
        host.db.insert_thread(&scout).unwrap();
        for id in [&child.id, &scout.id] {
            for kind in [NotifyKind::Finished, NotifyKind::NeedsYou, NotifyKind::Failed, NotifyKind::Limited, NotifyKind::Info] {
                host.notify(Some(id), "Session", "Notice", kind);
                assert!(events.try_recv().is_err(), "a child notifies nobody, not even the desktop");
            }
        }
        let mut delivered = |id: Option<&str>, kind| {
            host.notify(id, "Session", "Notice", kind);
            !events.try_recv().unwrap().native_only
        };
        host.register_device_connection("peer", "mesh");
        assert!(delivered(None, NotifyKind::Finished));
        host.set_connection_visible("local", true);
        host.set_connection_visible("phone", true);
        host.set_connection_visible("phone", false);
        assert!(!delivered(None, NotifyKind::NeedsYou));
        host.unregister_device_connection("local");
        assert!(delivered(None, NotifyKind::NeedsYou));
    }

    #[test]
    fn saving_a_setting_never_resets_the_others_when_one_is_unreadable() {
        let (_data, host) = test_host();
        let saved = json!({ "follow_up": "steer", "auto_compact_k": 50, "limit_policy": { "kind": "from-another-version" } });
        host.db.set_setting("environment", "settings", &saved);
        assert_eq!(host.settings().follow_up, crate::store::FollowUp::Steer, "the readable settings still load");
        host.set_setting("remove_merged_worktrees", json!(true)).unwrap();
        let stored = host.db.setting("environment", "settings").unwrap();
        assert_eq!(stored["follow_up"], json!("steer"));
        assert_eq!(stored["auto_compact_k"], json!(50));
        assert_eq!(stored["remove_merged_worktrees"], json!(true));
        assert_eq!(stored["limit_policy"], json!({ "kind": "from-another-version" }), "the unreadable one is kept as saved");
        assert!(host.set_setting("limit_policy.kind", json!("nonsense")).is_err(), "a bad value is still refused");
    }

    #[test]
    fn the_guard_resolves_a_path_before_it_compares() {
        let (data, host) = test_host();
        // A folder outside the host's own, reached directly and through `..` from one it may use.
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "x").unwrap();
        if path_under_home(outside.path()) {
            return; // Inside home the guard rightly allows it and there is nothing to refuse.
        }
        assert!(host.allowed_path(&data.path().join("state.sqlite")), "the data folder is the host's own");
        let escape = data.path().join("..").join(outside.path().file_name().unwrap()).join("secret.txt");
        assert!(!host.allowed_path(&escape), "`..` cannot walk out of an allowed folder");
        let secret = outside.path().join("secret.txt");
        assert!(!host.allowed_path(&secret));
        assert_eq!(host.resolve_path(&escape).unwrap(), dunce::canonicalize(&secret).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_cannot_smuggle_a_path_out_of_the_folders_the_host_may_use() {
        let (data, host) = test_host();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "x").unwrap();
        if path_under_home(outside.path()) {
            return;
        }
        let link = data.path().join("shortcut");
        std::os::unix::fs::symlink(outside.path(), &link).unwrap();
        assert!(!host.allowed_path(&link.join("secret.txt")), "the link resolves to a folder outside");
    }

    #[test]
    fn a_system_folder_is_never_a_workspace() {
        let (_data, host) = test_host();
        assert_eq!(host.workspace("/", true).unwrap_err().0, ErrorCode::BadRequest);
        let home = directories::BaseDirs::new().unwrap().home_dir().to_path_buf();
        assert_eq!(host.workspace(&home.to_string_lossy(), true).unwrap_err().0, ErrorCode::BadRequest);
        if cfg!(unix) {
            assert_eq!(host.workspace("/etc", true).unwrap_err().0, ErrorCode::BadRequest);
        }
        assert_eq!(host.workspace("/nowhere/at/all", true).unwrap_err().0, ErrorCode::NotFound);
    }

    #[test]
    fn a_folder_outside_home_needs_the_orchestrate_scope() {
        let (data, host) = test_host();
        let outside = tempfile::tempdir().unwrap();
        let raw = outside.path().to_string_lossy().into_owned();
        let under_home = path_under_home(outside.path());
        assert!(host.workspace(&raw, true).is_ok(), "the orchestrate scope may work anywhere");
        if !under_home {
            assert_eq!(host.workspace(&raw, false).unwrap_err().0, ErrorCode::Forbidden);
        }
        assert!(host.workspace(&data.path().to_string_lossy(), false).is_ok(), "the data folder is the host's own");
    }

    #[cfg(unix)]
    #[test]
    fn the_advert_is_private_from_the_moment_it_exists() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = advert_path(dir.path());
        write_advert(&path, "{\"token\":\"t\"}").unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "the token is readable by its owner only");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"token\":\"t\"}");
        let leftovers: Vec<_> = std::fs::read_dir(dir.path()).unwrap().filter_map(Result::ok).filter(|e| e.file_name() != "host.json").collect();
        assert!(leftovers.is_empty(), "no temporary file is left behind");
    }

    #[test]
    fn clean_generated_title_strips_quotes_period_and_caps_length() {
        assert_eq!(clean_generated_title("  \"Fix mobile footer.\" \n").as_deref(), Some("Fix mobile footer"));
        assert_eq!(clean_generated_title("   \"\"   "), None);
        let long = "a".repeat(150);
        assert_eq!(clean_generated_title(&long).map(|s| s.chars().count()), Some(120));
    }

    #[tokio::test]
    async fn regenerate_title_rejects_missing_and_empty_sessions() {
        let (_data, host) = test_host();
        let err = host.regenerate_title("missing").await.unwrap_err();
        assert_eq!(err.code, ErrorCode::NotFound);

        host.db.insert_thread(&ThreadSummary { id: "t-empty".into(), cwd: "/w".into(), title: "New session".into(), ..Default::default() }).unwrap();
        let err = host.regenerate_title("t-empty").await.unwrap_err();
        assert_eq!(err.code, ErrorCode::BadRequest);
    }
}
