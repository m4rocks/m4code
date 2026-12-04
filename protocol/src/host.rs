//! `host/hello`: the first request on a connection, and how a client and a host agree on what they both speak.

use serde::{Deserialize, Serialize};

use crate::path::PathStyle;

/// The protocol version this build speaks. Raise it when a message changes shape; add a capability instead when a
/// host only gains something new.
pub const PROTOCOL: u32 = 1;

/// The client's `host/hello` params.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hello {
    pub protocol: u32,
    pub client: ClientKind,
    /// What the client asks the host to do for it.
    #[serde(default)]
    pub capabilities: Vec<ClientCapability>,
    /// Issued bearer token for cross-origin web clients and remote desktops (same-origin web uses its cookie).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    /// Optional human-readable name for this client (e.g. machine name or browser label).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    /// Set when the connecting client is itself an m4code desktop host, so peers can identify it in the mesh.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_host_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientKind {
    Desktop,
    Web,
    /// A kind of client from a newer build. The host serves it like any other.
    #[serde(other)]
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientCapability {
    /// The client has no syntax highlighter, so the host attaches highlighted spans to file text and diffs.
    Highlight,
    /// A capability from a newer client. The host ignores it.
    #[serde(other)]
    Unknown,
}

/// The host's answer to `host/hello`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Welcome {
    /// The host's own id, created once and kept in its data folder. Clients key everything by it, not by address.
    pub host: String,
    /// The machine's name, as the sidebar shows it.
    pub machine: String,
    /// The m4code version the host runs.
    pub version: String,
    /// The highest protocol version both sides speak.
    pub protocol: u32,
    /// Path separator convention on this host.
    #[serde(default)]
    pub path_style: PathStyle,
    #[serde(default)]
    pub capabilities: Vec<HostCapability>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostCapability {
    Chat,
    Git,
    Files,
    Terminal,
    Lsp,
    Github,
    Highlight,
    Settings,
    Presence,
    /// A capability from a newer host. The client treats the feature as missing.
    #[serde(other)]
    Unknown,
}

impl Welcome {
    /// The version a host and a client speak: the lower of the two. The client decides whether that is too old.
    pub fn agreed_protocol(host_protocol: u32, hello: &Hello) -> u32 {
        host_protocol.min(hello.protocol)
    }

    pub fn has(&self, capability: HostCapability) -> bool {
        capability != HostCapability::Unknown && self.capabilities.contains(&capability)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hello_and_welcome_match_the_documented_shape() {
        let hello: Hello = serde_json::from_value(json!({ "protocol": 1, "client": "web", "capabilities": ["highlight"] })).unwrap();
        assert_eq!(hello, Hello { protocol: 1, client: ClientKind::Web, capabilities: vec![ClientCapability::Highlight], token: None, device_name: None, peer_host_id: None });
        let welcome = Welcome {
            host: "4f0c".into(),
            machine: "desktop".into(),
            version: "0.12.1".into(),
            protocol: 1,
            path_style: PathStyle::Posix,
            capabilities: vec![HostCapability::Chat, HostCapability::Git],
        };
        assert_eq!(serde_json::to_value(&welcome).unwrap(), json!({
            "host": "4f0c", "machine": "desktop", "version": "0.12.1", "protocol": 1, "path_style": "posix", "capabilities": ["chat", "git"],
        }));
    }

    #[test]
    fn capabilities_from_a_newer_side_parse_as_unknown_and_count_as_missing() {
        let welcome: Welcome = serde_json::from_value(json!({
            "host": "h", "machine": "m", "version": "9.0.0", "protocol": 3, "capabilities": ["chat", "teleport"],
        })).unwrap();
        assert_eq!(welcome.capabilities, vec![HostCapability::Chat, HostCapability::Unknown]);
        assert!(welcome.has(HostCapability::Chat));
        assert!(!welcome.has(HostCapability::Unknown));
        assert!(!welcome.has(HostCapability::Terminal));
        let hello: Hello = serde_json::from_value(json!({ "protocol": 2, "client": "desktop", "capabilities": ["x"] })).unwrap();
        assert_eq!(hello.capabilities, vec![ClientCapability::Unknown]);
    }

    #[test]
    fn the_agreed_version_is_the_lower_one() {
        let hello = |protocol| Hello { protocol, client: ClientKind::Desktop, capabilities: vec![], token: None, device_name: None, peer_host_id: None };
        assert_eq!(Welcome::agreed_protocol(2, &hello(1)), 1);
        assert_eq!(Welcome::agreed_protocol(1, &hello(3)), 1);
    }
}
