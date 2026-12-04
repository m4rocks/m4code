//! Typed RPC bridge between the axum WebSocket server and the GPUI workspace/host.

use m4code_protocol::host::{HostCapability, PROTOCOL, Welcome};
use m4code_protocol::path::PathStyle;
use m4code_protocol::rpc::{Call, Error, Reply};

/// One incoming RPC call from a connected WebSocket client to be handled on the GPUI host thread.
pub struct RpcJob {
    pub device_id: String,
    pub call: Call,
    pub reply: tokio::sync::oneshot::Sender<Result<Reply, Error>>,
}

/// Capabilities advertised by this desktop host.
pub fn host_capabilities() -> Vec<HostCapability> {
    vec![
        HostCapability::Chat,
        HostCapability::Git,
        HostCapability::Files,
        HostCapability::Terminal,
        HostCapability::Lsp,
        HostCapability::Github,
        HostCapability::Settings,
        HostCapability::Presence,
    ]
}

/// Build the `Welcome` descriptor for this host (used by both `/m4code/info` and `host/hello`).
pub fn host_welcome(host_id: &str, machine: &str, agreed_protocol: u32) -> Welcome {
    Welcome {
        host: host_id.to_string(),
        machine: machine.to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        protocol: agreed_protocol.min(PROTOCOL),
        path_style: PathStyle::current(),
        capabilities: host_capabilities(),
    }
}

/// Best-effort local machine display name when Tailscale does not supply one.
pub fn local_machine_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "m4code host".into())
}
