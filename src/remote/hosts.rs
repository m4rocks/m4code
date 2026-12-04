//! Multi-host connection manager for desktop-to-desktop and browser remote control and project merging.

use std::collections::HashMap;

use m4code_protocol::path::{HostId, SessionKey};
#[cfg(native)]
use m4code_protocol::rpc::HostNotification;
use m4code_protocol::session;
use m4code_protocol::workspace::{PeerHost, ProjectGroupKey, ProjectSummary, SessionSummary, WorkspaceSnapshot};
#[cfg(native)]
use tokio::sync::mpsc;

#[cfg(native)]
use super::client::{PairedHost, PairedHostsFile, RemoteClient, RemoteEvent};

#[cfg(not(native))]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PairedHost {
    pub host_id: String,
    pub machine: String,
    pub origin: String,
    pub token: String,
}

/// State of one paired remote host in the local desktop workspace.
pub struct ConnectedHost {
    pub paired: PairedHost,
    #[cfg(native)]
    pub client: Option<RemoteClient>,
    pub workspace: Option<WorkspaceSnapshot>,
    pub online: bool,
    pub error: Option<String>,
}

/// Manages all paired remote hosts, discovered Tailscale peers, and open remote session mirrors.
pub struct RemoteHosts {
    #[cfg(native)]
    pub file: PairedHostsFile,
    pub hosts: HashMap<String, ConnectedHost>,
    #[allow(dead_code)]
    pub discovered: Vec<PeerHost>,
    pub mirrors: HashMap<SessionKey, session::Mirror>,
    pub active_remote: Option<SessionKey>,
    #[cfg(native)]
    pub events_tx: mpsc::Sender<RemoteEvent>,
    #[cfg(native)]
    pub events_rx: mpsc::Receiver<RemoteEvent>,
}

impl Default for RemoteHosts {
    fn default() -> Self {
        #[cfg(native)]
        {
            let file = PairedHostsFile::load();
            let (events_tx, events_rx) = mpsc::channel(128);
            let mut hosts = HashMap::new();
            for paired in &file.hosts {
                hosts.insert(
                    paired.host_id.clone(),
                    ConnectedHost {
                        paired: paired.clone(),
                        client: None,
                        workspace: None,
                        online: false,
                        error: None,
                    },
                );
            }
            Self {
                file,
                hosts,
                discovered: Vec::new(),
                mirrors: HashMap::new(),
                active_remote: None,
                events_tx,
                events_rx,
            }
        }
        #[cfg(not(native))]
        {
            Self {
                hosts: HashMap::new(),
                discovered: Vec::new(),
                mirrors: HashMap::new(),
                active_remote: None,
            }
        }
    }
}

impl RemoteHosts {
    /// Save a newly paired remote host and register it for connection.
    #[cfg(native)]
    pub fn add_paired(&mut self, paired: PairedHost) -> Result<(), String> {
        self.file.upsert(paired.clone());
        self.file.save()?;
        self.hosts.insert(
            paired.host_id.clone(),
            ConnectedHost {
                paired,
                client: None,
                workspace: None,
                online: false,
                error: None,
            },
        );
        Ok(())
    }

    /// Remove a paired remote host and drop its cached state.
    #[cfg(native)]
    pub fn remove_paired(&mut self, host_id: &str) -> Result<(), String> {
        self.file.remove(host_id);
        self.file.save()?;
        self.hosts.remove(host_id);
        self.mirrors.retain(|k, _| k.host.as_str() != host_id);
        if self.active_remote.as_ref().is_some_and(|k| k.host.as_str() == host_id) {
            self.active_remote = None;
        }
        Ok(())
    }

    /// Record a live connection and its initial workspace snapshot.
    #[cfg(native)]
    pub fn mark_connected(&mut self, host_id: &str, client: RemoteClient, snapshot: WorkspaceSnapshot) {
        if let Some(entry) = self.hosts.get_mut(host_id) {
            entry.paired.machine = client.welcome.machine.clone();
            entry.client = Some(client);
            entry.workspace = Some(snapshot);
            entry.online = true;
            entry.error = None;
        }
    }

    /// Mark a host offline (clearing its cached sessions per `docs/design/remote.md`: clients cache nothing).
    #[cfg(native)]
    pub fn mark_offline(&mut self, host_id: &str, error: Option<String>) {
        if let Some(entry) = self.hosts.get_mut(host_id) {
            entry.client = None;
            entry.workspace = None;
            entry.online = false;
            entry.error = error;
        }
        self.mirrors.retain(|k, _| k.host.as_str() != host_id);
    }

    /// Drain incoming notifications from all connected remote hosts.
    /// Returns `(changed, resync_keys)` where `resync_keys` are sessions that hit a gap/resync and need a fresh snapshot.
    #[cfg(native)]
    pub fn drain_events(&mut self) -> (bool, Vec<SessionKey>) {
        let mut changed = false;
        let mut resync = Vec::new();
        while let Ok(ev) = self.events_rx.try_recv() {
            changed = true;
            match ev {
                RemoteEvent::Notification { host_id, notification } => match notification {
                    HostNotification::WorkspaceChanged(snap) => {
                        if let Some(entry) = self.hosts.get_mut(&host_id) {
                            entry.workspace = Some(snap);
                            entry.online = true;
                        }
                    }
                    HostNotification::Session(notif) => {
                        let key = SessionKey::new(host_id, notif.session());
                        if let Some(mirror) = self.mirrors.get_mut(&key)
                            && mirror.apply(&notif).is_err()
                            && !resync.contains(&key)
                        {
                            resync.push(key);
                        }
                    }
                    HostNotification::TerminalScreen(_)
                    | HostNotification::TerminalExited { .. }
                    | HostNotification::LspMessage { .. } => {}
                },
                RemoteEvent::Disconnected { host_id } => {
                    self.mark_offline(&host_id, Some("Disconnected".into()));
                }
            }
        }
        (changed, resync)
    }

    /// True when at least one remote host is connected (machine badges are hidden when only local is connected).
    #[allow(dead_code)]
    pub fn has_connected_remote(&self) -> bool {
        self.hosts.values().any(|h| h.online)
    }

    /// All live remote sessions across connected hosts, tagged with `(host_id, machine, session)`.
    pub fn remote_sessions(&self) -> Vec<(String, String, &SessionSummary)> {
        let mut out = Vec::new();
        for (host_id, host) in &self.hosts {
            if !host.online { continue; }
            let Some(ws) = &host.workspace else { continue };
            for session in &ws.sessions {
                out.push((host_id.clone(), host.paired.machine.clone(), session));
            }
        }
        out.sort_by_key(|a| std::cmp::Reverse(a.2.updated_at));
        out
    }

    /// Group projects across the local host and all connected remote hosts by normalized Git remote.
    #[allow(dead_code)]
    pub fn merged_project_groups(
        &self,
        local_projects: &[ProjectSummary],
    ) -> HashMap<ProjectGroupKey, Vec<(HostId, ProjectSummary)>> {
        let mut groups: HashMap<ProjectGroupKey, Vec<(HostId, ProjectSummary)>> = HashMap::new();
        let local_id = HostId::local();
        for p in local_projects {
            let key = ProjectGroupKey::for_project(&local_id, p);
            groups.entry(key).or_default().push((local_id.clone(), p.clone()));
        }
        for (host_id, host) in &self.hosts {
            if !host.online { continue; }
            let Some(ws) = &host.workspace else { continue };
            let hid = HostId::from(host_id.as_str());
            for p in &ws.projects {
                let key = ProjectGroupKey::for_project(&hid, p);
                groups.entry(key).or_default().push((hid.clone(), p.clone()));
            }
        }
        groups
    }
}

/// Deterministic hue index (0..6) hashed from a host id for consistent machine badges.
pub fn host_badge_color_index(host_id: &str) -> usize {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in host_id.bytes() {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    (hash as usize) % 6
}

#[cfg(test)]
mod tests {
    use super::*;
    use m4code_protocol::path::HostPath;

    #[test]
    fn merged_project_groups_combine_matching_remotes_and_keep_local_only_separate() {
        let mut rh = RemoteHosts::default();
        let paired = PairedHost {
            host_id: "desktop-1".into(),
            machine: "desktop".into(),
            origin: "https://desktop.tail.ts.net:8734".into(),
            token: "t".into(),
        };
        rh.hosts.insert(
            "desktop-1".into(),
            ConnectedHost {
                paired,
                client: None,
                workspace: Some(WorkspaceSnapshot {
                    seq: 1,
                    host: HostId::from("desktop-1"),
                    machine: "desktop".into(),
                    projects: vec![
                        ProjectSummary {
                            id: "rp1".into(),
                            name: "m4code".into(),
                            path: HostPath::from(r"C:\dev\m4code"),
                            branch: Some("main".into()),
                            remote: Some("github.com/m4rocks/m4code".into()),
                        },
                        ProjectSummary {
                            id: "rp2".into(),
                            name: "scratch".into(),
                            path: HostPath::from(r"C:\dev\scratch"),
                            branch: None,
                            remote: None,
                        },
                    ],
                    sessions: vec![],
                }),
                online: true,
                error: None,
            },
        );
        let local = vec![
            ProjectSummary {
                id: "lp1".into(),
                name: "m4code".into(),
                path: HostPath::from("/Users/m4/m4code"),
                branch: Some("main".into()),
                remote: Some("github.com/m4rocks/m4code".into()),
            },
            ProjectSummary {
                id: "lp2".into(),
                name: "scratch".into(),
                path: HostPath::from("/Users/m4/scratch"),
                branch: None,
                remote: None,
            },
        ];
        let groups = rh.merged_project_groups(&local);
        assert_eq!(groups.len(), 3, "m4code merges into 1 group, the two remote-less scratch repos stay 2 separate groups");
        let merged = &groups[&ProjectGroupKey::Remote("github.com/m4rocks/m4code".into())];
        assert_eq!(merged.len(), 2);
    }
}
