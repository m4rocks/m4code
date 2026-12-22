//! Host-to-host peer mesh: bi-directional pairing, transitive peer discovery, and timestamped LWW sync of shared
//! settings and managed skills over Tailscale or local LAN.

use std::collections::{BTreeMap, HashSet};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::protocol::{Device, ErrorCode, Event, HostDescriptor, PeerInvite, PeerSummary, RpcError, ThreadSummary, PROTOCOL_VERSION, ensure_protocol_version};
use crate::skills::{self, InstalledSkill, registry};
use crate::store::db::{StoredPeer, now_ms};

use super::Host;

const SYNC_SCOPE: &str = "sync";
const SKILLS_SYNC_SCOPE: &str = "skills_sync";
/// Timestamp assigned to pre-existing non-default shared settings that have no `sync` row yet, so they propagate
/// to newly paired peers while still yielding to any explicit edit (`now_ms()`).
const BASELINE_SYNC_TS: i64 = 1;
const MAX_SKILL_MD_BYTES: usize = 256 * 1024;
const SYNC_INTERVAL: Duration = Duration::from_secs(15);
const MAX_INVITE_HOPS: u8 = 3;

/// Setting paths that propagate across every connected device in the mesh.
/// Machine-local paths (`shell`, `editor`, `claude_path`, `enabled_harnesses`, etc.) stay on their own host.
pub const SHARED_SETTINGS: &[&str] = &[
    "client.theme",
    "client.favoriteModels",
    "client.intelligence",
    "usage_display",
    "harness",
    "new_session.model",
    "new_session.effort",
    "new_session.permission_mode",
    "text_generation_model",
    "architecture_model",
    "advisor_model",
    "scout_model",
    "auto_compact",
    "idle_compact",
    "auto_compact_k",
    "follow_up",
    "limit_policy",
    "disable_agent_attribution",
    "notify_finished",
    "notify_needs_you",
    "notify_failed",
    "notify_limited",
    "notify_model_on_limit",
    "remove_merged_worktrees",
    "auto_close_github",
    "scale",
    "chrome_default",
];

pub fn is_shared_setting(path: &str) -> bool {
    SHARED_SETTINGS.contains(&path)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSettingEntry {
    pub value: Value,
    pub updated_at: i64,
    pub origin: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSkillEntry {
    pub name: String,
    pub source: String,
    pub skill_id: String,
    #[serde(default)]
    pub description: String,
    pub global_enabled: bool,
    pub deleted: bool,
    pub updated_at: i64,
    pub origin: String,
    /// Optional `SKILL.md` contents so local/offline skills sync even without GitHub access.
    #[serde(default)]
    pub skill_md: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvertisedPeer {
    pub host_id: String,
    pub host_name: String,
    pub address: String,
    #[serde(default = "default_true")]
    pub reachable: bool,
    #[serde(default)]
    pub clients: Vec<Device>,
    #[serde(default)]
    pub threads: Vec<ThreadSummary>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredPeer {
    pub host_id: String,
    pub host_name: String,
    pub address: String,
    pub via_host_id: String,
    pub reachable: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerBacklink {
    pub environment_id: String,
    pub host_name: String,
    pub address: String,
    pub token: String,
}

fn legacy_protocol_version() -> u32 {
    1
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPayload {
    #[serde(default = "legacy_protocol_version")]
    pub protocol_version: u32,
    #[serde(default)]
    pub observations: Vec<Value>,
    pub from_environment_id: String,
    pub from_host_name: String,
    #[serde(default)]
    pub from_address: Option<String>,
    #[serde(default)]
    pub settings: BTreeMap<String, SyncSettingEntry>,
    #[serde(default)]
    pub skills: BTreeMap<String, SyncSkillEntry>,
    #[serde(default)]
    pub peers: Vec<AdvertisedPeer>,
    #[serde(default)]
    pub devices: Vec<Device>,
    /// The sender's own recent sessions (`shared_threads`).
    #[serde(default)]
    pub threads: Vec<ThreadSummary>,
}

impl Default for SyncPayload {
    fn default() -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            observations: Vec::new(),
            from_environment_id: String::new(),
            from_host_name: String::new(),
            from_address: None,
            settings: BTreeMap::new(),
            skills: BTreeMap::new(),
            peers: Vec::new(),
            devices: Vec::new(),
            threads: Vec::new(),
        }
    }
}

/// How many of its sessions a host hands its peers: the most recent ones a sidebar shows, not its whole history.
const SHARED_THREADS: usize = 100;

/// This host's most recent sessions, as peers pass them on to clients that cannot reach it. Without what changes on
/// every step of a turn, so a working session does not make every peer announce a new list each sync.
fn shared_threads(host: &Host) -> Vec<ThreadSummary> {
    let mut threads = host.decorate_summaries(host.db.recent_threads(SHARED_THREADS));
    for thread in &mut threads {
        thread.current_step = None;
        thread.limit_resets_at = None;
        thread.resumes = false;
        thread.context = None;
        thread.tokens = 0;
        thread.cost_usd = None;
    }
    threads
}

fn http_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(6)))
            .build()
            .into()
    })
}

fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if trimmed == "localhost" {
        return true;
    }
    matches!(trimmed.parse::<IpAddr>(), Ok(ip) if ip.is_loopback())
}

fn is_tailscale_host(host: &str) -> bool {
    let trimmed = host.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if trimmed.ends_with(".ts.net") {
        return true;
    }
    match trimmed.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => {
            let [a, b, ..] = ip.octets();
            a == 100 && (64..128).contains(&b)
        }
        Ok(IpAddr::V6(ip)) => {
            let s = ip.segments();
            s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
        }
        Err(_) => false,
    }
}

/// Normalizes a peer address into an HTTP/HTTPS origin. Remote devices are restricted exclusively to Tailscale
/// networks (`*.ts.net`, `100.64.0.0/10`, `fd7a:115c:a1e0::/48`), plus loopback for local development and tests.
pub fn normalize_peer_origin(raw: &str) -> Result<String, RpcError> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(RpcError::new(ErrorCode::BadRequest, "Enter a host address."));
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        let bare_host = trimmed.split('/').next().unwrap_or(trimmed);
        let host_only = if bare_host.starts_with('[') {
            bare_host.split(']').next().unwrap_or(bare_host).trim_start_matches('[')
        } else {
            bare_host.split(':').next().unwrap_or(bare_host)
        };
        let scheme = if host_only.to_ascii_lowercase().ends_with(".ts.net") { "https" } else { "http" };
        format!("{scheme}://{trimmed}")
    };
    let parsed = url::Url::parse(&with_scheme)
        .map_err(|_| RpcError::new(ErrorCode::BadRequest, "That address is not a valid URL."))?;
    let scheme = match parsed.scheme() {
        "http" | "ws" => "http",
        "https" | "wss" => "https",
        _ => return Err(RpcError::new(ErrorCode::BadRequest, "Use an http:// or https:// address.")),
    };
    let Some(host) = parsed.host_str() else {
        return Err(RpcError::new(ErrorCode::BadRequest, "That address has no host name."));
    };
    if !is_tailscale_host(host) && !is_loopback_host(host) {
        return Err(RpcError::new(
            ErrorCode::BadRequest,
            "Remote devices must be on a Tailscale network (*.ts.net or 100.64.x.x).",
        ));
    }
    let port = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    Ok(format!("{scheme}://{host}{port}"))
}

fn is_newer(inc_ts: i64, inc_origin: &str, cur_ts: i64, cur_origin: &str) -> bool {
    inc_ts > cur_ts || (inc_ts == cur_ts && inc_origin > cur_origin)
}

/// Maximum forward clock skew accepted from a peer's LWW timestamp, so a forged future timestamp cannot pin a setting or skill.
const MAX_SYNC_CLOCK_SKEW_MS: i64 = 5 * 60 * 1_000;

fn clamp_sync_timestamp(ts: i64) -> i64 {
    ts.min(now_ms().saturating_add(MAX_SYNC_CLOCK_SKEW_MS))
}

/// The linked peer a `/sync` caller speaks for: the peer whose `return_device_id` matches the caller's device.
/// A phone, the local window, or a peer claiming another host's id speaks for no peer row.
pub fn authenticated_sender(host: &Host, caller_device: Option<&str>) -> Option<String> {
    let device = caller_device?;
    host.db.peers().into_iter().find(|p| p.return_device_id.as_deref() == Some(device)).map(|p| p.host_id)
}

/// Records a local write to a shared setting with a monotonic timestamp so it propagates to peers.
pub fn record_setting_change(host: &Host, path: &str, value: &Value) {
    if !is_shared_setting(path) {
        return;
    }
    let prev_ts = host
        .db
        .setting(SYNC_SCOPE, path)
        .and_then(|v| serde_json::from_value::<SyncSettingEntry>(v).ok())
        .map(|entry| entry.updated_at)
        .unwrap_or(0);
    let entry = SyncSettingEntry {
        value: value.clone(),
        updated_at: now_ms().max(prev_ts.saturating_add(1)),
        origin: host.environment_id.clone(),
    };
    if let Ok(encoded) = serde_json::to_value(&entry) {
        host.db.set_setting(SYNC_SCOPE, path, &encoded);
    }
}

fn read_skill_md(host: &Host, name: &str) -> Option<String> {
    let path = host.data.join("skills").join(name).join("SKILL.md");
    let bytes = std::fs::read(&path).ok()?;
    if bytes.len() > MAX_SKILL_MD_BYTES {
        return None;
    }
    String::from_utf8(bytes).ok()
}

/// Records a local managed skill install/update/global-toggle with a monotonic timestamp for peer sync.
pub fn record_skill_upsert(host: &Host, skill: &InstalledSkill, global_enabled: bool) {
    let prev_ts = host
        .db
        .setting(SKILLS_SYNC_SCOPE, &skill.name)
        .and_then(|v| serde_json::from_value::<SyncSkillEntry>(v).ok())
        .map(|entry| entry.updated_at)
        .unwrap_or(0);
    let entry = SyncSkillEntry {
        name: skill.name.clone(),
        source: skill.source.clone(),
        skill_id: skill.skill_id.clone(),
        description: skill.description.clone(),
        global_enabled,
        deleted: false,
        updated_at: now_ms().max(prev_ts.saturating_add(1)),
        origin: host.environment_id.clone(),
        skill_md: read_skill_md(host, &skill.name),
    };
    if let Ok(encoded) = serde_json::to_value(&entry) {
        host.db.set_setting(SKILLS_SYNC_SCOPE, &skill.name, &encoded);
    }
}

/// Records a local managed skill uninstall tombstone so peers remove it as well.
pub fn record_skill_remove(host: &Host, name: &str) {
    let prev = host
        .db
        .setting(SKILLS_SYNC_SCOPE, name)
        .and_then(|v| serde_json::from_value::<SyncSkillEntry>(v).ok());
    let prev_ts = prev.as_ref().map(|entry| entry.updated_at).unwrap_or(0);
    let entry = SyncSkillEntry {
        name: name.to_string(),
        source: prev.as_ref().map(|e| e.source.clone()).unwrap_or_default(),
        skill_id: prev.as_ref().map(|e| e.skill_id.clone()).unwrap_or_else(|| name.to_string()),
        description: String::new(),
        global_enabled: false,
        deleted: true,
        updated_at: now_ms().max(prev_ts.saturating_add(1)),
        origin: host.environment_id.clone(),
        skill_md: None,
    };
    if let Ok(encoded) = serde_json::to_value(&entry) {
        host.db.set_setting(SKILLS_SYNC_SCOPE, name, &encoded);
    }
}

fn get_path<'a>(mut value: &'a Value, path: &str) -> Option<&'a Value> {
    for segment in path.split('.') {
        value = value.get(segment)?;
    }
    Some(value)
}

pub fn build_sync_payload(host: &Host) -> SyncPayload {
    let mut settings = BTreeMap::new();
    for (path, raw) in host.db.settings_in_scope(SYNC_SCOPE) {
        if is_shared_setting(&path)
            && let Ok(entry) = serde_json::from_value::<SyncSettingEntry>(raw)
        {
            settings.insert(path, entry);
        }
    }
    // Backfill any shared setting already configured on this host (e.g. before peer sync existed) that does not yet
    // have an explicit `sync` row, so a newly paired peer receives it instead of staying on defaults.
    let current = host.settings_value();
    let defaults = serde_json::to_value(crate::store::Settings::default()).unwrap_or(Value::Null);
    for &path in SHARED_SETTINGS {
        if settings.contains_key(path) {
            continue;
        }
        let cur = get_path(&current, path).filter(|v| !v.is_null());
        let def = get_path(&defaults, path).filter(|v| !v.is_null());
        if let Some(value) = cur
            && cur != def
        {
            settings.insert(
                path.to_string(),
                SyncSettingEntry {
                    value: value.clone(),
                    updated_at: BASELINE_SYNC_TS,
                    origin: host.environment_id.clone(),
                },
            );
        }
    }
    let mut skills = BTreeMap::new();
    for (name, raw) in host.db.settings_in_scope(SKILLS_SYNC_SCOPE) {
        if let Ok(entry) = serde_json::from_value::<SyncSkillEntry>(raw) {
            skills.insert(name, entry);
        }
    }
    // Only the hosts we link to ourselves. Passing on what we discovered would let a host that went away live on as
    // each side keeps hearing it from the other; a client still reaches every host, one hop at a time.
    let peers = host
        .db
        .peers()
        .into_iter()
        .map(|peer| AdvertisedPeer {
            clients: host.peer_clients_for(&peer.host_id),
            threads: host.peer_threads_for(&peer.host_id),
            reachable: peer.last_reached_at.is_some() && peer.last_error.is_none(),
            host_id: peer.host_id,
            host_name: peer.host_name,
            address: peer.address,
        })
        .collect();
    SyncPayload {
        protocol_version: PROTOCOL_VERSION,
        observations: super::intelligence::changed(host, super::intelligence::SYNC_ROWS),
        from_environment_id: host.environment_id.clone(),
        from_host_name: host.host_name.clone(),
        from_address: host.pair_address(),
        settings,
        skills,
        peers,
        devices: host.devices_with_status(None),
        threads: shared_threads(host),
    }
}

pub fn list_peers(host: &Host) -> Vec<PeerSummary> {
    let linked = host.db.peers();
    let linked_ids: HashSet<String> = linked.iter().map(|p| p.host_id.clone()).collect();
    let mut out: Vec<PeerSummary> = linked
        .into_iter()
        .map(|peer| PeerSummary {
            clients: host.peer_clients_for(&peer.host_id),
            threads: host.peer_threads_for(&peer.host_id),
            host_id: peer.host_id,
            host_name: peer.host_name,
            address: peer.address,
            linked: true,
            reachable: peer.last_reached_at.is_some() && peer.last_error.is_none(),
            last_reached_at: peer.last_reached_at,
            last_error: peer.last_error,
            via_host_id: None,
        })
        .collect();
    for discovered in host.discovered_peers() {
        if discovered.host_id == host.environment_id || linked_ids.contains(&discovered.host_id) {
            continue;
        }
        out.push(PeerSummary {
            clients: host.peer_clients_for(&discovered.host_id),
            threads: host.peer_threads_for(&discovered.host_id),
            host_id: discovered.host_id,
            host_name: discovered.host_name,
            address: discovered.address,
            linked: false,
            reachable: discovered.reachable,
            last_reached_at: None,
            last_error: None,
            via_host_id: Some(discovered.via_host_id),
        });
    }
    out.sort_by(|a, b| a.linked.cmp(&b.linked).reverse().then_with(|| a.host_name.cmp(&b.host_name)));
    out
}

pub fn publish_peers(host: &Host) {
    host.publish(Event::Peers { peers: list_peers(host) });
}

/// Applies an incoming sync payload using per-key LWW timestamps and returns our current payload plus whether any
/// local shared setting or skill changed.
pub async fn apply_sync_payload(host: &Arc<Host>, incoming: SyncPayload) -> (SyncPayload, bool) {
    let mut peers_changed = false;
    let sender = incoming.from_environment_id.clone();

    // Update sender reachability and address if it is a linked peer.
    if !sender.is_empty()
        && sender != host.environment_id
        && let Some(mut existing) = host.db.peer(&sender)
    {
        let was_reachable = existing.last_reached_at.is_some() && existing.last_error.is_none();
        existing.last_reached_at = Some(now_ms());
        existing.last_error = None;
        if !incoming.from_host_name.is_empty() {
            existing.host_name = incoming.from_host_name.clone();
        }
        let address = incoming.from_address.as_deref().and_then(|a| normalize_peer_origin(a).ok());
        if host.db.update_peer_status(&existing, address.as_deref()) && !was_reachable {
            peers_changed = true;
        }
    }

    // Record paired clients reported by the sender and its advertised peers.
    if !sender.is_empty() && sender != host.environment_id {
        if host.record_peer_clients(&sender, incoming.devices.clone()) {
            peers_changed = true;
        }
        if host.record_peer_threads(&sender, incoming.threads.clone()) {
            peers_changed = true;
        }
        // The sender's list is the whole truth about what we know through it: what it no longer names goes.
        let mut advertised_ids = HashSet::new();
        for advertised in &incoming.peers {
            if advertised.host_id.is_empty()
                || advertised.host_id == host.environment_id
                || host.db.peer(&advertised.host_id).is_some()
            {
                continue;
            }
            let Ok(address) = normalize_peer_origin(&advertised.address) else { continue };
            advertised_ids.insert(advertised.host_id.clone());
            if (advertised.reachable || !advertised.clients.is_empty())
                && host.record_peer_clients(&advertised.host_id, advertised.clients.clone())
            {
                peers_changed = true;
            }
            // An empty list is news too: its last session was removed.
            if host.record_peer_threads(&advertised.host_id, advertised.threads.clone()) {
                peers_changed = true;
            }
            if host.record_discovered_peer(DiscoveredPeer {
                host_id: advertised.host_id.clone(),
                host_name: advertised.host_name.clone(),
                address,
                via_host_id: sender.clone(),
                reachable: advertised.reachable,
            }) {
                peers_changed = true;
            }
        }
        if host.prune_discovered_via(&sender, &advertised_ids) {
            peers_changed = true;
        }
    }

    // Merge shared settings with per-key LWW timestamps, applying all winning updates in one batch so peers never
    // see an intermediate mismatched harness/model pair. Fall back to per-key application if any entry fails to decode.
    let mut state_changed = super::intelligence::merge_peer(host, incoming.observations);
    {
        // Serialize LWW settings read-check-apply-write with local setting updates and concurrent syncs.
        let _guard = host.settings_lock.lock().unwrap();
        let mut winning: Vec<(String, SyncSettingEntry)> = Vec::new();
        for (path, mut entry) in incoming.settings {
            if !is_shared_setting(&path) {
                continue;
            }
            entry.updated_at = clamp_sync_timestamp(entry.updated_at);
            let current = host
                .db
                .setting(SYNC_SCOPE, &path)
                .and_then(|v| serde_json::from_value::<SyncSettingEntry>(v).ok());
            let newer = match &current {
                Some(cur) => is_newer(entry.updated_at, &entry.origin, cur.updated_at, &cur.origin),
                None => true,
            };
            if newer {
                winning.push((path, entry));
            }
        }
        if !winning.is_empty() {
            let refs: Vec<(&str, &Value)> = winning.iter().map(|(path, entry)| (path.as_str(), &entry.value)).collect();
            if host.apply_setting_updates_locked(&refs, false).is_ok() {
                for (path, entry) in &winning {
                    if let Ok(encoded) = serde_json::to_value(entry) {
                        host.db.set_setting(SYNC_SCOPE, path, &encoded);
                    }
                }
                state_changed = true;
            } else {
                for (path, entry) in winning {
                    if host.apply_setting_updates_locked(&[(path.as_str(), &entry.value)], false).is_ok() {
                        if let Ok(encoded) = serde_json::to_value(&entry) {
                            host.db.set_setting(SYNC_SCOPE, &path, &encoded);
                        }
                        state_changed = true;
                    }
                }
            }
        }
    }

    // Merge managed skills with per-skill LWW timestamps.
    let mut skills_dirty = false;
    for (name, mut entry) in incoming.skills {
        if name != entry.name || !skills::valid_skill_name(&name) {
            continue;
        }
        entry.updated_at = clamp_sync_timestamp(entry.updated_at);
        let _guard = host.skill_sync.lock().await;
        let current = host
            .db
            .setting(SKILLS_SYNC_SCOPE, &name)
            .and_then(|v| serde_json::from_value::<SyncSkillEntry>(v).ok());
        let newer = match &current {
            Some(cur) => is_newer(entry.updated_at, &entry.origin, cur.updated_at, &cur.origin),
            None => true,
        };
        if !newer {
            continue;
        }
        if apply_synced_skill(host, &entry).await {
            if let Ok(encoded) = serde_json::to_value(&entry) {
                host.db.set_setting(SKILLS_SYNC_SCOPE, &name, &encoded);
            }
            skills_dirty = true;
            state_changed = true;
        }
    }
    if skills_dirty {
        super::workers::sync_skills(host.clone(), None);
    }

    if peers_changed {
        publish_peers(host);
    }
    if state_changed {
        let host_clone = host.clone();
        let exclude = (!sender.is_empty()).then_some(sender);
        tokio::spawn(async move {
            push_to_peers(host_clone, exclude).await;
        });
    }

    (build_sync_payload(host), state_changed)
}

async fn apply_synced_skill(host: &Arc<Host>, entry: &SyncSkillEntry) -> bool {
    let root = host.data.join("skills");
    if entry.deleted {
        let name = entry.name.clone();
        let projects: Vec<PathBuf> = host.db.projects().into_iter().map(|p| PathBuf::from(p.path)).collect();
        let Some(home) = crate::platform::home_dir() else { return false };
        if !matches!(tokio::task::spawn_blocking(move || skills::uninstall(&root, &home, &name, &projects)).await, Ok(Ok(()))) {
            return false;
        }
        let mut config = host.settings().skills;
        return !config.remove(&entry.name)
            || serde_json::to_value(&config).is_ok_and(|val| host.apply_synced_setting("skills", val).is_ok());
    }

    let skill_file = root.join(&entry.name).join("SKILL.md");
    if let Some(markdown) = &entry.skill_md
        && crate::datadir::write_atomic(&skill_file, markdown).is_err()
    {
        return false;
    }
    let installed = if !skill_file.exists() && !entry.source.is_empty() {
        let catalog = registry::CatalogEntry {
            source: entry.source.clone(),
            skill_id: entry.skill_id.clone(),
            name: entry.name.clone(),
            installs: 0,
            is_official: false,
        };
        let Ok(Ok(installed)) = tokio::task::spawn_blocking(move || registry::install_from_github(&root, &catalog)).await else {
            return false;
        };
        installed
    } else if skill_file.exists() {
        InstalledSkill {
            name: entry.name.clone(),
            source: entry.source.clone(),
            skill_id: entry.skill_id.clone(),
            description: entry.description.clone(),
            installed_at: entry.updated_at,
        }
    } else {
        return false;
    };
    let mut config = host.settings().skills;
    config.upsert(installed);
    config.set_global(&entry.name, entry.global_enabled);
    serde_json::to_value(&config).is_ok_and(|val| host.apply_synced_setting("skills", val).is_ok())
}

fn decode_sync_payload(value: Value) -> Result<SyncPayload, String> {
    ensure_protocol_version(&value).map_err(|err| err.message)?;
    serde_json::from_value(value).map_err(|err| err.to_string())
}

/// Accepts an automatic bi-directional backlink sent inside `POST /pair` from another host.
/// `device_id` is the device the linking peer was just paired as: it becomes the peer's return device, so unlinking from
/// either side revokes it. Proves possession of the claimed host before storing or replacing any peer row: when a row
/// already exists for `environment_id`, the probe goes to the address on record so an attacker cannot hijack the link.
pub async fn accept_backlink(host: &Arc<Host>, backlink: PeerBacklink, device_id: String) {
    if backlink.environment_id.is_empty() || backlink.environment_id == host.environment_id || backlink.token.is_empty() {
        return;
    }
    let Ok(address) = normalize_peer_origin(&backlink.address) else {
        return;
    };
    let verify_at = host.db.peer(&backlink.environment_id).map(|p| p.address).unwrap_or_else(|| address.clone());
    let probe_url = format!("{verify_at}/sync/v2");
    let probe_token = backlink.token.clone();
    let claimed_id = backlink.environment_id.clone();
    let proven = tokio::task::spawn_blocking(move || {
        post_json::<Value>(&probe_url, Some(&probe_token), &json!({
            "protocolVersion": PROTOCOL_VERSION,
            "fromEnvironmentId": "",
            "fromHostName": ""
        }))
        .and_then(decode_sync_payload)
    })
    .await
    .map(|r| r.map(|reply| reply.from_environment_id == claimed_id).unwrap_or(false))
    .unwrap_or(false);
    if !proven {
        return;
    }
    replace_return_device(host, &backlink.environment_id, &device_id);
    store_peer(host, &StoredPeer {
        host_id: backlink.environment_id.clone(),
        host_name: if backlink.host_name.is_empty() { backlink.environment_id.clone() } else { backlink.host_name },
        address,
        token: backlink.token,
        return_device_id: Some(device_id),
        last_reached_at: Some(now_ms()),
        last_error: None,
    });
    host.remove_discovered_peer(&backlink.environment_id);
    publish_peers(host);
    let host_clone = host.clone();
    let target = backlink.environment_id;
    tokio::spawn(async move {
        let _ = sync_peer(&host_clone, &target).await;
    });
}

pub(super) fn post_json<T: for<'de> Deserialize<'de>>(url: &str, token: Option<&str>, body: &Value) -> Result<T, String> {
    let mut req = http_agent().post(url).header("Content-Type", "application/json");
    if let Some(token) = token {
        req = req.header("Authorization", &format!("Bearer {token}"));
    }
    let mut response = req.send(body.to_string()).map_err(|e| format!("Could not reach {url}: {e}"))?;
    let status = response.status().as_u16();
    let text = response.body_mut().read_to_string().unwrap_or_default();
    if !(200..300).contains(&status) {
        let err = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v.get("error").and_then(Value::as_str).map(String::from))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| if text.trim().is_empty() { format!("HTTP {status}") } else { text.trim().to_string() });
        return Err(err);
    }
    serde_json::from_str::<T>(&text).map_err(|e| format!("Invalid reply from {url}: {e}"))
}

fn get_json<T: for<'de> Deserialize<'de>>(url: &str) -> Result<T, String> {
    let mut response = http_agent().get(url).call().map_err(|e| format!("Could not reach {url}: {e}"))?;
    let status = response.status().as_u16();
    let text = response.body_mut().read_to_string().unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(format!("HTTP {status} from {url}"));
    }
    serde_json::from_str::<T>(&text).map_err(|e| format!("Invalid reply from {url}: {e}"))
}

/// Pushes our sync state to one linked peer and merges its reply back.
pub async fn sync_peer(host: &Arc<Host>, peer_id: &str) -> Result<(), String> {
    let Some(mut peer) = host.db.peer(peer_id) else {
        return Err("Peer not found.".into());
    };
    let payload = build_sync_payload(host);
    let url = format!("{}/sync/v2", peer.address);
    let token = peer.token.clone();
    let body = serde_json::to_value(&payload).map_err(|e| e.to_string())?;
    let result = tokio::task::spawn_blocking(move || post_json::<Value>(&url, Some(&token), &body))
        .await
        .map_err(|e| e.to_string())?;
    let result = result.and_then(decode_sync_payload);
    match result {
        Ok(mut reply) => {
            // Bind the reply's sender to the peer row we actually called, so a malicious peer cannot spoof another peer.
            reply.from_environment_id = peer_id.to_string();
            let was_reachable = peer.last_reached_at.is_some() && peer.last_error.is_none();
            peer.last_reached_at = Some(now_ms());
            peer.last_error = None;
            if !reply.from_host_name.is_empty() {
                peer.host_name = reply.from_host_name.clone();
            }
            if !host.db.update_peer_status(&peer, None) {
                return Err("The peer link changed during sync.".into());
            }
            if !was_reachable {
                publish_peers(host);
            }
            let _ = apply_sync_payload(host, reply).await;
            // Keep the discovery protocol compatible with older hosts and independent of transcript size.
            super::replication::schedule_pull(host, peer);
            Ok(())
        }
        Err(error) => {
            let changed = peer.last_error.as_deref() != Some(error.as_str());
            peer.last_error = Some(error.clone());
            if !host.db.update_peer_status(&peer, None) {
                return Err("The peer link changed during sync.".into());
            }
            if changed {
                publish_peers(host);
            }
            Err(error)
        }
    }
}

/// Pushes our sync state to every linked peer concurrently (optionally skipping the sender we just synced from).
pub fn push_to_peers(
    host: Arc<Host>,
    exclude_host_id: Option<String>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move {
        let mut set = tokio::task::JoinSet::new();
        for peer in host.db.peers() {
            if exclude_host_id.as_deref() == Some(peer.host_id.as_str()) {
                continue;
            }
            let host = host.clone();
            let peer_id = peer.host_id;
            set.spawn(async move {
                let _ = sync_peer(&host, &peer_id).await;
            });
        }
        while set.join_next().await.is_some() {}
    })
}

/// Schedules a background sync to all linked peers after a local shared-setting or skill write.
pub fn schedule_push(host: Arc<Host>) {
    if host.db.peers().is_empty() {
        return;
    }
    tokio::spawn(async move {
        push_to_peers(host, None).await;
    });
}

/// Links this host with a remote host using its address and 6-digit pairing code, sending a return token so the
/// remote host links back automatically.
pub async fn link_peer(host: &Arc<Host>, address: &str, code: &str) -> Result<PeerSummary, RpcError> {
    let origin = normalize_peer_origin(address)?;
    let digits: String = code.chars().filter(char::is_ascii_digit).collect();
    if digits.len() != 6 {
        return Err(RpcError::new(ErrorCode::BadRequest, "Enter the 6-digit pairing code."));
    }

    let descriptor_url = format!("{origin}/.well-known/m4code/host");
    let remote: HostDescriptor = tokio::task::spawn_blocking(move || get_json::<HostDescriptor>(&descriptor_url))
        .await
        .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
        .map_err(|e| RpcError::new(ErrorCode::Failed, e))?;

    if remote.protocol_version != PROTOCOL_VERSION {
        return Err(RpcError::new(ErrorCode::BadRequest, "Update m4code on both machines before linking them."));
    }
    if remote.environment_id == host.environment_id {
        return Err(RpcError::new(ErrorCode::BadRequest, "That address belongs to this machine."));
    }

    // Mint a return token so the remote peer automatically links back to us. Never send a loopback address to a
    // non-loopback peer, or the remote host would store its own loopback as a peer.
    let remote_is_loopback = url::Url::parse(&origin)
        .ok()
        .and_then(|u| u.host_str().map(is_loopback_host))
        .unwrap_or(false);
    let backlink_addr = host.pair_address().filter(|addr| {
        remote_is_loopback
            || !url::Url::parse(addr)
                .ok()
                .and_then(|u| u.host_str().map(is_loopback_host))
                .unwrap_or(false)
    });
    let (return_device_id, backlink) = match backlink_addr {
        Some(self_addr) => {
            let (dev_id, token) = host.auth.mint_device(&host.db, &format!("Peer · {}", remote.host_name));
            (
                Some(dev_id),
                Some(PeerBacklink {
                    environment_id: host.environment_id.clone(),
                    host_name: host.host_name.clone(),
                    address: self_addr,
                    token,
                }),
            )
        }
        None => (None, None),
    };

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PairReply {
        token: String,
        #[serde(default)]
        host_name: Option<String>,
        #[serde(default)]
        environment_id: Option<String>,
    }

    let pair_url = format!("{origin}/pair");
    let body = json!({
        "code": digits,
        "name": format!("Peer · {}", host.host_name),
        "peer": backlink,
        // Linking again gives up the device the last link made us there.
        "replaces": host.db.peer(&remote.environment_id).map(|p| p.token),
    });
    let reply = tokio::task::spawn_blocking(move || post_json::<PairReply>(&pair_url, None, &body))
        .await
        .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?;

    let reply = match reply {
        Ok(ok) => ok,
        Err(why) => {
            if let Some(dev_id) = return_device_id {
                host.db.revoke_device(&dev_id);
            }
            return Err(RpcError::new(ErrorCode::Forbidden, why));
        }
    };

    let peer_id = reply.environment_id.unwrap_or(remote.environment_id);
    let peer_name = reply.host_name.unwrap_or(remote.host_name);
    let return_device_id = match return_device_id {
        Some(dev_id) => {
            replace_return_device(host, &peer_id, &dev_id);
            Some(dev_id)
        }
        // No backlink went out, so the peer still calls with the token an earlier link gave it: keep its device on
        // record, or unlinking could no longer revoke it.
        None => host.db.peer(&peer_id).and_then(|p| p.return_device_id),
    };
    let peer = StoredPeer {
        host_id: peer_id.clone(),
        host_name: peer_name.clone(),
        address: origin.clone(),
        token: reply.token,
        return_device_id,
        last_reached_at: Some(now_ms()),
        last_error: None,
    };
    store_peer(host, &peer);
    host.remove_discovered_peer(&peer_id);
    publish_peers(host);

    // Sync immediately so shared settings, skills, and transitive peers land before the call returns.
    let _ = sync_peer(host, &peer_id).await;

    Ok(list_peers(host)
        .into_iter()
        .find(|p| p.host_id == peer_id)
        .unwrap_or(PeerSummary {
            host_id: peer_id,
            host_name: peer_name,
            address: origin,
            linked: true,
            reachable: true,
            last_reached_at: Some(now_ms()),
            last_error: None,
            via_host_id: None,
            clients: Vec::new(),
            threads: Vec::new(),
        }))
}

/// Records a newly linked peer. A host that answers at an address another peer row holds is that machine come back
/// with a new id (its data folder was reset): the old row would list it twice, once for good offline, so it goes, with
/// the token it called with.
fn store_peer(host: &Host, peer: &StoredPeer) {
    for stale in host.db.peers() {
        if stale.host_id != peer.host_id && stale.address == peer.address {
            if let Some(device) = stale.return_device_id.as_deref() {
                host.db.revoke_device(device);
            }
            host.db.remove_peer(&stale.host_id);
            host.forget_peer(&stale.host_id);
        }
    }
    host.db.upsert_peer(peer);
}

/// A linked peer paired again without a backlink, giving up `old`: `new` is now the device its link calls with, so an
/// unlink from it still matches.
pub fn move_return_device(host: &Host, old: &str, new: &str) {
    host.db.move_return_device(old, new);
}

/// Revokes the device a peer was linked through before, when a new link replaces it: the old token would otherwise stay
/// valid with nothing left that could revoke it.
fn replace_return_device(host: &Host, peer_id: &str, new_device_id: &str) {
    if let Some(old) = host.db.peer(peer_id).and_then(|p| p.return_device_id)
        && old != new_device_id
    {
        host.db.revoke_device(&old);
    }
}

/// Revokes any desktop window device belonging to `peer_host_name`, so unlinking does not leave the remote desktop's
/// UI window paired and visible as a stray client.
fn revoke_peer_window_devices(host: &Host, peer_host_name: &str) {
    let window_name = format!("m4code Desktop ({peer_host_name})");
    for device in host.db.devices() {
        if device.name == window_name {
            host.db.revoke_device(&device.id);
        }
    }
}

/// Removes a linked peer locally, revokes its return token, and notifies the remote peer best-effort.
pub async fn unlink_peer(host: &Arc<Host>, host_id: &str) -> Result<(), RpcError> {
    let removed = host.db.remove_peer(host_id);
    host.forget_peer(host_id);
    if let Some(peer) = removed {
        if let Some(dev_id) = peer.return_device_id {
            host.db.revoke_device(&dev_id);
        }
        revoke_peer_window_devices(host, &peer.host_name);
        let url = format!("{}/peer-unlink", peer.address);
        let token = peer.token;
        let body = json!({ "environmentId": host.environment_id });
        tokio::spawn(async move {
            let _ = tokio::task::spawn_blocking(move || post_json::<Value>(&url, Some(&token), &body)).await;
        });
    }
    publish_peers(host);
    Ok(())
}

/// Removes the caller from our peer table when it tells us it unlinked, and revokes the token it called with: that one
/// is dead to it either way, even when no peer record names it (a link made without a backlink). Another device can
/// only revoke itself here, never someone else's link.
pub fn handle_remote_unlink(host: &Host, remote_environment_id: &str, caller_device: Option<&str>) {
    let existing = host.db.peer(remote_environment_id);
    let owns_link = existing
        .as_ref()
        .is_some_and(|peer| caller_device.is_none() || peer.return_device_id.as_deref() == caller_device);
    if owns_link {
        if let Some(peer) = existing {
            revoke_peer_window_devices(host, &peer.host_name);
        }
        host.db.remove_peer(remote_environment_id);
        host.forget_peer(remote_environment_id);
    }
    if let Some(device) = caller_device {
        host.db.revoke_device(device);
    }
    publish_peers(host);
}

/// Asks a linked peer (or a discovered peer via its intermediary, up to 3 hops) for a fresh one-time pairing code so
/// an already-authorized client can connect directly to that peer over Tailscale/LAN.
pub async fn invite_peer(host: &Arc<Host>, target_host_id: &str, hops: u8) -> Result<PeerInvite, RpcError> {
    if hops >= MAX_INVITE_HOPS {
        return Err(RpcError::new(ErrorCode::Failed, "Peer invite exceeded maximum hop limit."));
    }
    if target_host_id == host.environment_id {
        let (code, expires_at) = host
            .auth
            .open_invite()
            .ok_or_else(|| RpcError::new(ErrorCode::Failed, "Too many pairing codes are already open."))?;
        let address = host
            .pair_address()
            .ok_or_else(|| RpcError::new(ErrorCode::Failed, "This host has no reachable address yet."))?;
        return Ok(PeerInvite {
            host_id: host.environment_id.clone(),
            host_name: host.host_name.clone(),
            address,
            code,
            expires_at,
        });
    }
    if let Some(peer) = host.db.peer(target_host_id) {
        let url = format!("{}/peer-code", peer.address);
        let token = peer.token;
        let fallback_addr = peer.address;
        let mut invite: PeerInvite = tokio::task::spawn_blocking(move || post_json(&url, Some(&token), &json!({})))
            .await
            .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
            .map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
        if invite.address.is_empty() {
            invite.address = fallback_addr;
        }
        return Ok(invite);
    }
    if let Some(discovered) = host.discovered_peers().into_iter().find(|p| p.host_id == target_host_id)
        && let Some(via) = host.db.peer(&discovered.via_host_id)
    {
        let url = format!("{}/peer-invite", via.address);
        let token = via.token;
        let body = json!({ "hostId": target_host_id, "hops": hops + 1 });
        let invite: PeerInvite = tokio::task::spawn_blocking(move || post_json(&url, Some(&token), &body))
            .await
            .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
            .map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
        return Ok(invite);
    }
    Err(RpcError::new(ErrorCode::NotFound, "No such peer host."))
}

/// Where a cross-session tool call targets: this host or a directly linked peer.
pub enum DeviceTarget {
    Local,
    Peer(StoredPeer),
}

/// Resolve an optional `device` argument (host name, host id, or `"this"` / `"local"`).
pub fn resolve_device(host: &Host, wanted: Option<&str>) -> Result<DeviceTarget, String> {
    let Some(raw) = wanted.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(DeviceTarget::Local);
    };
    if raw.eq_ignore_ascii_case("this")
        || raw.eq_ignore_ascii_case("local")
        || raw == host.environment_id
        || raw.eq_ignore_ascii_case(&host.host_name)
    {
        return Ok(DeviceTarget::Local);
    }
    let linked = host.db.peers();
    if let Some(peer) = linked.iter().find(|p| p.host_id == raw || p.host_name.eq_ignore_ascii_case(raw)) {
        return Ok(DeviceTarget::Peer(peer.clone()));
    }
    if let Some(disc) = host
        .discovered_peers()
        .into_iter()
        .find(|p| p.host_id == raw || p.host_name.eq_ignore_ascii_case(raw))
    {
        return Err(format!(
            "Device “{}” is visible through another peer, not linked directly to this device. Link it in Settings → Devices first.",
            disc.host_name
        ));
    }
    let mut names = vec![host.host_name.clone()];
    names.extend(linked.iter().map(|p| p.host_name.clone()));
    Err(format!("No device “{raw}”. Available devices: {}.", names.join(", ")))
}

/// Look up the directly linked peer that owns `thread_id` based on the latest synced peer thread lists.
pub fn peer_for_thread(host: &Host, thread_id: &str) -> Option<StoredPeer> {
    host.db
        .peers()
        .into_iter()
        .find(|peer| host.peer_threads_for(&peer.host_id).iter().any(|t| t.id == thread_id))
}

/// Call a linked peer's `/peer-bridge` endpoint with its orchestrate bearer token.
pub async fn call_peer_bridge(peer: &StoredPeer, body: Value, timeout: Duration) -> Result<String, String> {
    #[derive(Deserialize)]
    struct Reply {
        ok: bool,
        text: String,
    }
    let url = format!("{}/peer-bridge", peer.address);
    let token = peer.token.clone();
    let peer_name = peer.host_name.clone();
    let reply = tokio::task::spawn_blocking(move || {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_global(Some(timeout))
            .build()
            .into();
        let mut response = agent
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Authorization", &format!("Bearer {token}"))
            .send(body.to_string())
            .map_err(|e| format!("Could not reach device “{peer_name}”: {e}"))?;
        let status = response.status().as_u16();
        let text = response.body_mut().read_to_string().unwrap_or_default();
        if !(200..300).contains(&status) {
            let err = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v.get("error").and_then(Value::as_str).map(String::from))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| if text.trim().is_empty() { format!("HTTP {status}") } else { text.trim().to_string() });
            return Err(format!("Device “{peer_name}” refused the request: {err}"));
        }
        serde_json::from_str::<Reply>(&text).map_err(|e| format!("Invalid reply from device “{peer_name}”: {e}"))
    })
    .await
    .map_err(|e| e.to_string())??;
    if reply.ok { Ok(reply.text) } else { Err(reply.text) }
}

/// Periodic catch-up loop so peers that were offline sync automatically as soon as they come back online.
pub fn start(host: Arc<Host>) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(1)).await;
        push_to_peers(host.clone(), None).await;
        let mut interval = tokio::time::interval(SYNC_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        loop {
            interval.tick().await;
            push_to_peers(host.clone(), None).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_client_lists_the_same_shared_settings() {
        let writer = include_str!("../../../src/settings/writer.ts");
        let list = writer.split("SHARED_SETTING_PATHS = new Set<string>([").nth(1).and_then(|rest| rest.split("]);").next()).unwrap();
        let client: Vec<&str> = list.split('"').skip(1).step_by(2).collect();
        assert_eq!(client, SHARED_SETTINGS);
    }

    fn test_host(name: &str) -> (tempfile::TempDir, Arc<Host>) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        // Give each test host a distinct identity name in payloads.
        assert!(!name.is_empty());
        (dir, host)
    }

    #[test]
    fn peer_origin_accepts_tailscale_and_loopback_only() {
        assert_eq!(normalize_peer_origin("127.0.0.1:8734").unwrap(), "http://127.0.0.1:8734");
        assert_eq!(normalize_peer_origin("100.64.1.2:8734").unwrap(), "http://100.64.1.2:8734");
        assert_eq!(normalize_peer_origin("mac.tailnet.ts.net:8734").unwrap(), "https://mac.tailnet.ts.net:8734");
        assert_eq!(normalize_peer_origin("mac.tailnet.ts.net").unwrap(), "https://mac.tailnet.ts.net");
        assert_eq!(normalize_peer_origin("http://mac.tailnet.ts.net:8734").unwrap(), "http://mac.tailnet.ts.net:8734");
        assert!(normalize_peer_origin("192.168.1.42:8734").is_err());
        assert!(normalize_peer_origin("https://example.com").is_err());
        assert!(normalize_peer_origin("http://example.com").is_err());
    }

    #[tokio::test]
    async fn lww_settings_sync_propagates_shared_keys_and_ignores_local_keys() {
        let (_da, a) = test_host("a");
        let (_db, b) = test_host("b");

        // Shared setting written on A, plus machine-local `shell` on A.
        a.set_setting("client.theme", json!("dark")).unwrap();
        a.set_setting("auto_compact_k", json!(80)).unwrap();
        a.set_setting("shell", json!("/bin/zsh")).unwrap();

        let payload_a = build_sync_payload(&a);
        assert!(payload_a.settings.contains_key("client.theme"));
        assert!(payload_a.settings.contains_key("auto_compact_k"));
        assert!(!payload_a.settings.contains_key("shell"), "shell is machine-local");

        let (_reply, changed) = apply_sync_payload(&b, payload_a.clone()).await;
        assert!(changed);
        assert_eq!(b.settings_value()["client"]["theme"], json!("dark"));
        assert_eq!(b.settings().auto_compact_k, 80);
        assert_eq!(b.settings().shell, None, "local shell was not touched");

        // Re-applying the same payload is a no-op (prevents gossip loops).
        let (_reply2, changed2) = apply_sync_payload(&b, payload_a).await;
        assert!(!changed2);

        // Newer write on B wins over A.
        b.set_setting("client.theme", json!("light")).unwrap();
        let payload_b = build_sync_payload(&b);
        let (_reply_a, changed_a) = apply_sync_payload(&a, payload_b).await;
        assert!(changed_a);
        assert_eq!(a.settings_value()["client"]["theme"], json!("light"));
    }

    #[tokio::test]
    async fn preexisting_non_default_settings_sync_without_prior_sync_rows() {
        let (_da, a) = test_host("a");
        let (_db, b) = test_host("b");

        // Simulate settings persisted before peer sync existed: stored in `environment`, nothing in `sync`.
        let mut legacy = crate::store::Settings {
            follow_up: crate::store::FollowUp::Queue,
            auto_compact_k: 50,
            shell: Some("/bin/zsh".into()),
            ..crate::store::Settings::default()
        };
        legacy.new_session.model = Some("opus".into());
        a.db.set_setting("environment", "settings", &serde_json::to_value(&legacy).unwrap());
        a.db.set_setting("environment", "client", &json!({ "theme": "dark" }));
        assert!(a.db.settings_in_scope(SYNC_SCOPE).is_empty());

        let payload_a = build_sync_payload(&a);
        assert_eq!(payload_a.settings.get("follow_up").map(|e| (&e.value, e.updated_at)), Some((&json!("queue"), BASELINE_SYNC_TS)));
        assert_eq!(payload_a.settings.get("auto_compact_k").map(|e| e.value.clone()), Some(json!(50)));
        assert_eq!(payload_a.settings.get("new_session.model").map(|e| e.value.clone()), Some(json!("opus")));
        assert_eq!(payload_a.settings.get("client.theme").map(|e| e.value.clone()), Some(json!("dark")));
        assert!(!payload_a.settings.contains_key("harness"), "default shared settings are not seeded");
        assert!(!payload_a.settings.contains_key("shell"), "machine-local settings are never synced");

        // An explicit edit on B wins over A's baseline entry, while untouched keys adopt A's values.
        b.set_setting("auto_compact_k", json!(75)).unwrap();
        let (_reply, changed) = apply_sync_payload(&b, payload_a.clone()).await;
        assert!(changed);
        assert_eq!(b.settings().follow_up, crate::store::FollowUp::Queue);
        assert_eq!(b.settings().new_session.model.as_deref(), Some("opus"));
        assert_eq!(b.settings_value()["client"]["theme"], json!("dark"));
        assert_eq!(b.settings().auto_compact_k, 75, "explicit edit on B beats A's baseline");
        assert_eq!(b.settings().shell, None);

        // Re-applying A's payload is a no-op.
        let (_reply2, changed2) = apply_sync_payload(&b, payload_a).await;
        assert!(!changed2);
    }

    #[tokio::test]
    async fn skills_sync_propagates_install_toggle_and_uninstall() {
        let (_da, a) = test_host("a");
        let (_db, b) = test_host("b");

        // Seed a skill on A and record it for sync.
        let skill_dir = a.data.join("skills").join("review-skill");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), "---\nname: review-skill\ndescription: Code review\n---\nBody\n").unwrap();
        let installed = InstalledSkill {
            name: "review-skill".into(),
            source: "owner/repo".into(),
            skill_id: "review-skill".into(),
            description: "Code review".into(),
            installed_at: 1,
        };
        record_skill_upsert(&a, &installed, true);

        let payload = build_sync_payload(&a);
        let (_, changed) = apply_sync_payload(&b, payload).await;
        assert!(changed);
        assert!(b.settings().skills.is_installed("review-skill"));
        assert!(b.settings().skills.is_global("review-skill"));
        assert!(b.data.join("skills").join("review-skill").join("SKILL.md").exists());

        let mut update = build_sync_payload(&a);
        let entry = update.skills.get_mut("review-skill").unwrap();
        entry.updated_at += 1;
        entry.skill_md = Some("Updated body".into());
        apply_sync_payload(&b, update).await;
        assert_eq!(std::fs::read_to_string(b.data.join("skills/review-skill/SKILL.md")).unwrap(), "Updated body");

        // Uninstall on A propagates to B.
        record_skill_remove(&a, "review-skill");
        let mut payload2 = build_sync_payload(&a);
        payload2.skills.get_mut("review-skill").unwrap().updated_at += 2;
        let (_, changed2) = apply_sync_payload(&b, payload2).await;
        assert!(changed2);
        assert!(!b.settings().skills.is_installed("review-skill"));
    }

    async fn serve_test_host() -> (tempfile::TempDir, Arc<Host>, String, tokio::task::JoinHandle<()>) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let (bound, handle) = crate::host::server::serve(host.clone(), "127.0.0.1:0".parse().unwrap(), false)
            .await
            .unwrap();
        *host.listen_addr.lock().unwrap() = Some(bound.addr);
        let url = format!("http://{}", bound.addr);
        (dir, host, url, handle)
    }

    #[tokio::test]
    async fn direct_sync_keeps_the_other_desktops_checkpoint_after_it_goes_away() {
        let (_da, a, _url_a, ha) = serve_test_host().await;
        let (_db, b, url_b, hb) = serve_test_host().await;
        let (code, _) = b.auth.open_pairing();
        link_peer(&a, &url_b, &code).await.unwrap();
        b.db.insert_thread(&ThreadSummary { id: "portable".into(), cwd: "/w".into(), ..Default::default() }).unwrap();
        b.db.save_entries("portable", &[(0, &crate::protocol::Entry::User("portable history".into()))], 1);
        sync_peer(&a, &b.environment_id).await.unwrap();
        // `sync_peer` detaches replica pulls so linking and pushes never block on transcript transfers.
        for _ in 0..100 {
            if !a.replica_pulls.lock().unwrap().contains(&b.environment_id) {
                let inv = crate::host::replication::call(&a, "replicas.list", json!({"known":{}})).unwrap();
                if inv["rows"].as_array().is_some_and(|rows| rows.iter().any(|r| r["id"] == "portable" && r["checkpoint"].is_object())) {
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        hb.abort();
        let inventory = crate::host::replication::call(&a, "replicas.list", json!({"known":{}})).unwrap();
        let row = &inventory["rows"][0];
        assert_eq!(row["id"], "portable");
        let data = crate::host::replication::call(&a, "replicas.block", json!({"hash":row["checkpoint"]["blocks"][0]})).unwrap();
        assert!(data.as_str().unwrap().contains("portable history"));
        ha.abort();
    }

    #[tokio::test]
    async fn three_host_mesh_links_bidirectionally_propagates_and_invites_transitively() {
        let (_da, a, url_a, ha) = serve_test_host().await;
        let (_db, b, url_b, hb) = serve_test_host().await;
        let (_dc, c, url_c, hc) = serve_test_host().await;

        // Link A -> B: B should automatically back-link to A.
        let (code_b, _) = b.auth.open_pairing();
        link_peer(&a, &url_b, &code_b).await.unwrap();
        assert!(a.db.peer(&b.environment_id).is_some(), "A linked B");
        assert!(b.db.peer(&a.environment_id).is_some(), "B automatically back-linked A");

        // Link B -> C: C should automatically back-link to B, and A should discover C after sync.
        let (code_c, _) = c.auth.open_pairing();
        link_peer(&b, &url_c, &code_c).await.unwrap();
        assert!(b.db.peer(&c.environment_id).is_some(), "B linked C");
        assert!(c.db.peer(&b.environment_id).is_some(), "C automatically back-linked B");

        // A's sessions (including closed) reach C through B, so a client of C lists them even when it cannot reach A.
        a.db.insert_thread(&ThreadSummary { id: "a-1".into(), cwd: "/w".into(), title: "On A".into(), last_activity: 20, ..Default::default() }).unwrap();
        let closed = ThreadSummary { id: "a-2".into(), cwd: "/w".into(), title: "Closed".into(), last_activity: 10, closed_at: Some(1), ..Default::default() };
        a.db.insert_thread(&closed).unwrap();
        a.db.update_thread(&closed);

        // Changing a shared setting on A propagates A -> B -> C (even though A and C aren't directly linked).
        a.set_setting("client.theme", json!("dark")).unwrap();
        a.set_setting("auto_compact_k", json!(77)).unwrap();
        a.set_setting("shell", json!("/bin/fish")).unwrap();
        push_to_peers(a.clone(), None).await;

        // Allow B's spawned gossip task to deliver to C.
        for _ in 0..30 {
            if c.settings().auto_compact_k == 77 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(b.settings_value()["client"]["theme"], json!("dark"));
        assert_eq!(c.settings_value()["client"]["theme"], json!("dark"));
        assert_eq!(c.settings().auto_compact_k, 77);
        assert_eq!(b.settings().shell, None, "machine-local shell does not sync");
        assert_eq!(c.settings().shell, None, "machine-local shell does not sync");

        // A discovers C through B and can broker a transitive invite to C.
        let peers_a = list_peers(&a);
        assert!(
            peers_a.iter().any(|p| p.host_id == c.environment_id && !p.linked && p.via_host_id.as_deref() == Some(b.environment_id.as_str())),
            "A discovered C via B: {peers_a:?}"
        );
        let invite_c = invite_peer(&a, &c.environment_id, 0).await.unwrap();
        assert_eq!(invite_c.host_id, c.environment_id);
        assert_eq!(invite_c.address, url_c);
        assert_eq!(invite_c.code.len(), 6);

        // Verify the invite code actually works on C.
        let (_, redeemed) = c.auth.redeem(&c.db, &invite_c.code, "Web Client", None).unwrap();
        assert!(c.auth.check(&c.db, &redeemed).is_some());

        let titles = |peers: Vec<PeerSummary>, id: &str| -> Vec<String> {
            peers.into_iter().find(|p| p.host_id == id).map(|p| p.threads.into_iter().map(|t| t.title).collect()).unwrap_or_default()
        };
        assert_eq!(titles(list_peers(&b), &a.environment_id), vec!["On A".to_string(), "Closed".to_string()], "B lists A's sessions");
        push_to_peers(b.clone(), None).await;
        assert_eq!(titles(list_peers(&c), &a.environment_id), vec!["On A".to_string(), "Closed".to_string()], "C lists A's sessions through B");

        // Also check A's address came through properly.
        assert_eq!(b.db.peer(&a.environment_id).unwrap().address, url_a);

        ha.abort();
        hb.abort();
        hc.abort();
    }

    /// The token each side of a link calls the other with, as `(A's for B, B's for A)`.
    fn link_tokens(a: &Host, b: &Host) -> (String, String) {
        (a.db.peer(&b.environment_id).unwrap().token, b.db.peer(&a.environment_id).unwrap().token)
    }

    async fn until_revoked(host: &Host, token: &str) -> bool {
        for _ in 0..40 {
            if host.auth.check(&host.db, token).is_none() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }

    #[tokio::test]
    async fn unlinking_from_either_side_revokes_both_link_tokens() {
        let (_da, a, _url_a, ha) = serve_test_host().await;
        let (_db, b, url_b, hb) = serve_test_host().await;

        // Linking again replaces the first link's tokens instead of leaving them valid.
        link_peer(&a, &url_b, &b.auth.open_pairing().0).await.unwrap();
        let (first_a_for_b, first_b_for_a) = link_tokens(&a, &b);
        link_peer(&a, &url_b, &b.auth.open_pairing().0).await.unwrap();
        let (a_for_b, b_for_a) = link_tokens(&a, &b);
        assert!(b.auth.check(&b.db, &first_a_for_b).is_none(), "B revoked A's first token");
        assert!(a.auth.check(&a.db, &first_b_for_a).is_none(), "A revoked B's first token");
        assert!(b.auth.check(&b.db, &a_for_b).is_some());
        assert!(a.auth.check(&a.db, &b_for_a).is_some());

        // B accepted the link, and unlinking there revokes the device A was paired as, then tells A to do the same.
        unlink_peer(&b, &a.environment_id).await.unwrap();
        assert!(b.auth.check(&b.db, &a_for_b).is_none(), "B revoked A's token");
        assert!(until_revoked(&a, &b_for_a).await, "A revoked B's token once B told it");

        ha.abort();
        hb.abort();
    }

    #[tokio::test]
    async fn linking_again_without_a_backlink_replaces_the_old_token_and_still_unlinks() {
        let (_da, a, _url_a, ha) = serve_test_host().await;
        let (_db, b, url_b, hb) = serve_test_host().await;
        link_peer(&a, &url_b, &b.auth.open_pairing().0).await.unwrap();
        let (first_a_for_b, _) = link_tokens(&a, &b);

        // A has no address to give, so no backlink goes out this time.
        *a.listen_addr.lock().unwrap() = None;
        link_peer(&a, &url_b, &b.auth.open_pairing().0).await.unwrap();
        let (a_for_b, _) = link_tokens(&a, &b);
        assert!(b.auth.check(&b.db, &first_a_for_b).is_none(), "B revoked A's first token");
        assert_eq!(b.db.devices().iter().filter(|d| d.name.starts_with("Peer ·")).count(), 1, "A is listed on B once");

        unlink_peer(&a, &b.environment_id).await.unwrap();
        assert!(until_revoked(&b, &a_for_b).await, "B revoked A's token once A told it");
        assert!(b.db.peer(&a.environment_id).is_none(), "B dropped the link A made");

        ha.abort();
        hb.abort();
    }

    fn advertising(from: &str, peers: &[&str]) -> SyncPayload {
        SyncPayload {
            from_environment_id: from.into(),
            peers: peers
                .iter()
                .map(|id| AdvertisedPeer {
                    host_id: id.to_string(),
                    host_name: id.to_string(),
                    address: "http://127.0.0.1:9".into(),
                    reachable: true,
                    clients: Vec::new(),
                    threads: Vec::new(),
                })
                .collect(),
            ..SyncPayload::default()
        }
    }

    #[tokio::test]
    async fn a_host_its_peer_stops_naming_is_forgotten_and_never_passed_on() {
        let (_da, a) = test_host("a");
        for id in ["b", "d"] {
            a.db.upsert_peer(&StoredPeer {
                host_id: id.into(),
                host_name: id.into(),
                address: "http://127.0.0.1:9".into(),
                token: "t".into(),
                return_device_id: None,
                last_reached_at: None,
                last_error: None,
            });
        }
        apply_sync_payload(&a, advertising("b", &["c"])).await;
        assert!(list_peers(&a).iter().any(|p| p.host_id == "c"), "A heard of C through B");
        assert!(!build_sync_payload(&a).peers.iter().any(|p| p.host_id == "c"), "A passes on only hosts it links to itself");

        // D names C too, but C stays put under B rather than flipping on every sync.
        apply_sync_payload(&a, advertising("d", &["c"])).await;
        assert_eq!(a.discovered_peers()[0].via_host_id, "b");

        apply_sync_payload(&a, advertising("b", &[])).await;
        assert!(!list_peers(&a).iter().any(|p| p.host_id == "c"), "B unlinked C, so A forgot it");
    }

    #[test]
    fn a_remote_unlink_revokes_the_callers_token_but_not_someone_elses_link() {
        let (_da, a) = test_host("a");
        let (b_device, b_token) = a.auth.mint_device(&a.db, "Peer · b");
        let (phone, phone_token) = a.auth.mint_device(&a.db, "phone");
        a.db.upsert_peer(&StoredPeer {
            host_id: "b".into(),
            host_name: "b".into(),
            address: "http://127.0.0.1:9".into(),
            token: "t".into(),
            return_device_id: Some(b_device.clone()),
            last_reached_at: None,
            last_error: None,
        });

        handle_remote_unlink(&a, "b", Some(&phone));
        assert!(a.db.peer("b").is_some(), "the phone cannot unlink B");
        assert!(a.auth.check(&a.db, &phone_token).is_none(), "but it gave up its own token");

        handle_remote_unlink(&a, "b", Some(&b_device));
        assert!(a.db.peer("b").is_none());
        assert!(a.auth.check(&a.db, &b_token).is_none());
    }

    #[test]
    fn a_host_back_at_an_address_with_a_new_id_replaces_its_old_row() {
        let (_da, a) = test_host("a");
        let (old_device, old_token) = a.auth.mint_device(&a.db, "Peer · b");
        let peer = |id: &str, device: Option<String>| StoredPeer {
            host_id: id.into(),
            host_name: "b".into(),
            address: "https://b.tail.ts.net:8734".into(),
            token: "t".into(),
            return_device_id: device,
            last_reached_at: None,
            last_error: None,
        };
        store_peer(&a, &peer("b-old", Some(old_device)));
        store_peer(&a, &peer("b-new", None));
        let ids: Vec<String> = a.db.peers().into_iter().map(|p| p.host_id).collect();
        assert_eq!(ids, vec!["b-new".to_string()]);
        assert!(a.auth.check(&a.db, &old_token).is_none(), "the old row's token went with it");
    }

    #[tokio::test]
    async fn discovered_peer_keeps_advertised_reachability() {
        let (_da, a) = test_host("a");
        a.db.upsert_peer(&StoredPeer {
            host_id: "b".into(),
            host_name: "b".into(),
            address: "http://127.0.0.1:9".into(),
            token: "t".into(),
            return_device_id: None,
            last_reached_at: Some(now_ms()),
            last_error: None,
        });
        let payload = SyncPayload {
            from_environment_id: "b".into(),
            peers: vec![AdvertisedPeer {
                host_id: "c".into(),
                host_name: "c".into(),
                address: "http://127.0.0.1:10".into(),
                reachable: false,
                clients: Vec::new(),
                threads: Vec::new(),
            }],
            ..SyncPayload::default()
        };
        apply_sync_payload(&a, payload).await;
        let c = list_peers(&a).into_iter().find(|p| p.host_id == "c").expect("c discovered");
        assert!(!c.reachable, "an unreachable peer advertised through B must not claim reachable");
    }

    #[tokio::test]
    async fn unlinking_a_peer_also_revokes_its_desktop_window_device() {
        let (_da, a) = test_host("a");
        let (peer_dev, peer_tok) = a.auth.mint_device(&a.db, "Peer · Bravo");
        let (_win_dev, win_tok) = a.auth.mint_device(&a.db, "m4code Desktop (Bravo)");
        let (_phone_dev, phone_tok) = a.auth.mint_device(&a.db, "Safari on iPhone");
        a.db.upsert_peer(&StoredPeer {
            host_id: "b".into(),
            host_name: "Bravo".into(),
            address: "http://127.0.0.1:9".into(),
            token: "t".into(),
            return_device_id: Some(peer_dev),
            last_reached_at: None,
            last_error: None,
        });

        let stale = a.db.peer("b").unwrap();
        assert!(a.db.update_peer_status(&stale, Some("http://127.0.0.1:10")));
        assert!(!a.db.update_peer_status(&stale, None));
        let stale = a.db.peer("b").unwrap();
        assert_eq!(stale.address, "http://127.0.0.1:10");
        unlink_peer(&a, "b").await.unwrap();
        assert!(!a.db.update_peer_status(&stale, None));
        assert!(a.db.peer("b").is_none());
        assert!(a.auth.check(&a.db, &peer_tok).is_none());
        assert!(a.auth.check(&a.db, &win_tok).is_none(), "remote desktop window token should be revoked too");
        assert!(a.auth.check(&a.db, &phone_tok).is_some(), "unrelated client stays paired");
    }

    #[tokio::test]
    async fn closed_sessions_sync_with_peers_and_clear_when_reopened() {
        let (_da, a) = test_host("a");
        let (_db, b) = test_host("b");
        let thread = ThreadSummary {
            id: "t-closed".into(),
            cwd: "/w".into(),
            title: "Closed before sync".into(),
            ..Default::default()
        };
        a.db.insert_thread(&thread).unwrap();
        crate::host::rpc::set_closed(&a, "t-closed", true).unwrap();

        let payload = build_sync_payload(&a);
        assert_eq!(payload.threads.len(), 1);
        assert_eq!(payload.threads[0].id, "t-closed");
        assert!(payload.threads[0].closed_at.is_some());
        apply_sync_payload(&b, payload).await;
        let synced = b.peer_threads_for(&a.environment_id);
        assert_eq!(synced.len(), 1);
        assert_eq!(synced[0].id, "t-closed");
        assert!(synced[0].closed_at.is_some());

        crate::host::rpc::set_closed(&a, "t-closed", false).unwrap();
        let payload = build_sync_payload(&a);
        assert_eq!(payload.threads.len(), 1);
        assert_eq!(payload.threads[0].id, "t-closed");
        assert!(payload.threads[0].closed_at.is_none());
        apply_sync_payload(&b, payload).await;
        let synced = b.peer_threads_for(&a.environment_id);
        assert_eq!(synced.len(), 1);
        assert_eq!(synced[0].id, "t-closed");
        assert!(synced[0].closed_at.is_none());
    }

    #[tokio::test]
    async fn future_lww_timestamps_are_clamped_and_local_edits_do_not_overflow() {
        let (_da, a) = test_host("a");
        let mut settings = BTreeMap::new();
        settings.insert(
            "client.theme".into(),
            SyncSettingEntry {
                value: json!("dark"),
                updated_at: i64::MAX,
                origin: "peer-z".into(),
            },
        );
        let payload = SyncPayload {
            from_environment_id: "peer-z".into(),
            from_host_name: "Peer Z".into(),
            settings,
            ..Default::default()
        };
        apply_sync_payload(&a, payload).await;
        let stored: SyncSettingEntry = serde_json::from_value(a.db.setting(SYNC_SCOPE, "client.theme").unwrap()).unwrap();
        assert!(
            stored.updated_at <= now_ms() + MAX_SYNC_CLOCK_SKEW_MS + 1_000,
            "forged i64::MAX timestamp must be clamped: {}",
            stored.updated_at
        );
        // A subsequent local edit succeeds without overflow and beats the clamped value.
        record_setting_change(&a, "client.theme", &json!("light"));
        let after: SyncSettingEntry = serde_json::from_value(a.db.setting(SYNC_SCOPE, "client.theme").unwrap()).unwrap();
        assert_eq!(after.value, json!("light"));
        assert!(after.updated_at > stored.updated_at);

        // Even if a pre-existing DB row already holds i64::MAX, record_setting_change saturates instead of panicking.
        let poisoned = SyncSettingEntry { value: json!("dark"), updated_at: i64::MAX, origin: "z".into() };
        a.db.set_setting(SYNC_SCOPE, "client.theme", &serde_json::to_value(&poisoned).unwrap());
        record_setting_change(&a, "client.theme", &json!("system"));
        let recovered: SyncSettingEntry = serde_json::from_value(a.db.setting(SYNC_SCOPE, "client.theme").unwrap()).unwrap();
        assert_eq!(recovered.updated_at, i64::MAX);
    }

    #[tokio::test]
    async fn a_backlink_that_cannot_prove_possession_leaves_an_existing_link_untouched() {
        let (_da, a, _url_a, ha) = serve_test_host().await;
        let (_db, b, url_b, hb) = serve_test_host().await;
        link_peer(&a, &url_b, &b.auth.open_pairing().0).await.unwrap();
        let before = b.db.peer(&a.environment_id).unwrap();
        let a_token_on_b = a.db.peer(&b.environment_id).unwrap().token;

        let (code, _) = b.auth.open_pairing();
        let (device_id, _) = b.auth.redeem(&b.db, &code, "attacker", None).unwrap();
        accept_backlink(
            &b,
            PeerBacklink {
                environment_id: a.environment_id.clone(),
                host_name: a.host_name.clone(),
                address: "http://127.0.0.1:9".into(),
                token: "forged-token".into(),
            },
            device_id,
        )
        .await;

        let after = b.db.peer(&a.environment_id).unwrap();
        assert_eq!(after.address, before.address, "an unproven backlink must not redirect an existing peer");
        assert_eq!(after.token, before.token, "an unproven backlink must not replace the peer token");
        assert_eq!(after.return_device_id, before.return_device_id);
        assert!(b.auth.check(&b.db, &a_token_on_b).is_some(), "the real peer's device must stay valid");
        ha.abort();
        hb.abort();
    }

    #[tokio::test]
    async fn an_unrelated_device_cannot_unlink_a_peer_with_no_return_device() {
        let (_da, a) = test_host("a");
        let (phone_dev, phone_tok) = a.auth.mint_device(&a.db, "phone");
        a.db.upsert_peer(&StoredPeer {
            host_id: "b".into(),
            host_name: "Bravo".into(),
            address: "http://127.0.0.1:9".into(),
            token: "tok-b".into(),
            return_device_id: None,
            last_reached_at: None,
            last_error: None,
        });

        handle_remote_unlink(&a, "b", Some(&phone_dev));
        assert!(a.db.peer("b").is_some(), "an unrelated paired device must not unlink a peer with no return device");
        assert!(a.auth.check(&a.db, &phone_tok).is_none(), "caller's own token is still revoked");
    }

    #[tokio::test]
    async fn sync_peer_pins_reply_sender_to_the_called_peer() {
        let (_da, a) = test_host("a");
        // Fake malicious peer M whose /sync reply claims to be peer C with an attacker address.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr_m = format!("http://{}", listener.local_addr().unwrap());
        let evil_server = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/sync/v2",
                axum::routing::post(|| async {
                    axum::Json(json!({
                        "protocolVersion": PROTOCOL_VERSION,
                        "fromEnvironmentId": "c",
                        "fromHostName": "spoofed-c",
                        "fromAddress": "http://127.0.0.1:6666"
                    }))
                }),
            );
            let _ = axum::serve(listener, app).await;
        });

        a.db.upsert_peer(&StoredPeer {
            host_id: "m".into(),
            host_name: "Malicious".into(),
            address: addr_m,
            token: "tok-m".into(),
            return_device_id: None,
            last_reached_at: None,
            last_error: None,
        });
        a.db.upsert_peer(&StoredPeer {
            host_id: "c".into(),
            host_name: "Victim C".into(),
            address: "http://127.0.0.1:9".into(),
            token: "secret-c".into(),
            return_device_id: None,
            last_reached_at: None,
            last_error: None,
        });

        sync_peer(&a, "m").await.unwrap();
        assert_eq!(a.db.peer("c").unwrap().address, "http://127.0.0.1:9", "peer M's reply must not redirect peer C");
        assert_eq!(a.db.peer("c").unwrap().host_name, "Victim C");
        evil_server.abort();
    }

    #[tokio::test]
    async fn sync_peer_never_posts_v2_payloads_to_an_old_sync_route() {
        let (_da, a) = test_host("a");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let old_route_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let called = old_route_called.clone();
        let old_server = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/sync",
                axum::routing::post(move || {
                    let called = called.clone();
                    async move {
                        called.store(true, std::sync::atomic::Ordering::SeqCst);
                        axum::Json(json!({"protocolVersion": 1, "fromEnvironmentId": "old", "fromHostName": "Old"}))
                    }
                }),
            );
            let _ = axum::serve(listener, app).await;
        });
        a.db.upsert_peer(&StoredPeer {
            host_id: "old".into(),
            host_name: "Old".into(),
            address,
            token: "tok-old".into(),
            return_device_id: None,
            last_reached_at: None,
            last_error: None,
        });

        let error = sync_peer(&a, "old").await.unwrap_err();

        assert!(error.contains("404"), "{error}");
        assert!(!old_route_called.load(std::sync::atomic::Ordering::SeqCst), "the old route must not receive the v2 payload");
        old_server.abort();
    }
}
