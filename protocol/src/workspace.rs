//! Workspace-level protocol types: projects, sessions, and discovered peers.

use serde::{Deserialize, Serialize};

use crate::path::{HostId, HostPath};
use crate::session::Phase;

/// A project as reported by a host in `workspace/subscribe` and `workspace/changed`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectSummary {
    pub id: String,
    pub name: String,
    pub path: HostPath,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Normalized Git remote (`host/owner/repo`) used to merge identical repositories across hosts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
}

/// Live status of a session in the sidebar.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    #[default]
    Idle,
    Working,
    Waiting,
    Reconnecting,
    Failed,
}

/// A session row in `workspace/subscribe` and `workspace/changed`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionSummary {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    pub cwd: HostPath,
    pub provider: String,
    pub harness: String,
    pub phase: Phase,
    pub status: SessionStatus,
    pub working: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(default)]
    pub open: bool,
    #[serde(default)]
    pub updated_at: i64,
}

/// A client currently connected to a host over WebSocket.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectedClient {
    pub device_id: String,
    pub name: String,
    pub kind: crate::host::ClientKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_session: Option<String>,
    #[serde(default)]
    pub connected_at: i64,
}

/// Usage window summary in basis points (`0..=10000`, where `10000` is 100% used).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageWindowSummary {
    pub used_bps: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
}

/// Cached rate-limit usage for one harness on a host.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostUsageSummary {
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub five_hour: Option<UsageWindowSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seven_day: Option<UsageWindowSummary>,
}

/// `workspace/subscribe` result.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceSnapshot {
    pub seq: u64,
    pub host: HostId,
    pub machine: String,
    pub projects: Vec<ProjectSummary>,
    pub sessions: Vec<SessionSummary>,
    #[serde(default)]
    pub clients: Vec<ConnectedClient>,
    #[serde(default)]
    pub peers: Vec<PeerHost>,
    #[serde(default)]
    pub usage: Vec<HostUsageSummary>,
}

/// A discovered peer host on the user's tailnet.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerHost {
    pub host: HostId,
    pub machine: String,
    pub origin: String,
    pub version: String,
    pub protocol: u32,
    pub online: bool,
    pub paired: bool,
}

/// Grouping key for projects across connected hosts.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ProjectGroupKey {
    /// Identical repositories across hosts merge by normalized `origin` remote.
    Remote(String),
    /// Repositories without a remote stay scoped to their owning host and project id.
    Local(HostId, String),
}

impl ProjectGroupKey {
    pub fn for_project(host: &HostId, project: &ProjectSummary) -> Self {
        match project.remote.as_deref().filter(|r| !r.is_empty()) {
            Some(remote) => Self::Remote(remote.to_string()),
            None => Self::Local(host.clone(), project.id.clone()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_with_same_normalized_remote_share_a_group_key() {
        let mac = ProjectSummary {
            id: "p1".into(),
            name: "m4code".into(),
            path: HostPath::from("/Users/m4/m4code"),
            branch: Some("main".into()),
            remote: Some("github.com/m4rocks/m4code".into()),
        };
        let win = ProjectSummary {
            id: "p9".into(),
            name: "m4code".into(),
            path: HostPath::from(r"C:\dev\m4code"),
            branch: Some("main".into()),
            remote: Some("github.com/m4rocks/m4code".into()),
        };
        assert_eq!(
            ProjectGroupKey::for_project(&HostId::from("mac"), &mac),
            ProjectGroupKey::for_project(&HostId::from("win"), &win),
        );

        let local_only = ProjectSummary { remote: None, ..mac };
        assert_ne!(
            ProjectGroupKey::for_project(&HostId::from("mac"), &local_only),
            ProjectGroupKey::for_project(&HostId::from("win"), &local_only),
        );
    }
}
