//! Typed RPC envelope for both in-process and WebSocket transports.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::host::{Hello, Welcome};
use crate::path::HostPath;
use crate::session;
use crate::settings::{HostSettings, HostSettingsPatch};
use crate::thread::Entry;
use crate::workspace::{ConnectedClient, PeerHost, WorkspaceSnapshot};

/// Structured error kind returned in JSON-RPC error `data.kind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorKind {
    NotFound,
    Unsupported,
    AlreadyAnswered,
    Conflict,
    Unauthorized,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Error {
    pub kind: ErrorKind,
    pub message: String,
}

impl Error {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Failed, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::NotFound, message)
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Unauthorized, message)
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// Terminal screen snapshot / delta row sent by the host (alacritty_terminal does not compile for wasm).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalRow {
    pub row: u16,
    pub text: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalScreen {
    pub id: String,
    pub seq: u64,
    pub cols: u16,
    pub rows: u16,
    pub cursor_col: u16,
    pub cursor_row: u16,
    pub changed_rows: Vec<TerminalRow>,
    pub full: bool,
}

/// Client-to-host RPC calls.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params")]
pub enum Call {
    #[serde(rename = "host/hello")]
    HostHello(Hello),
    #[serde(rename = "hosts/list")]
    HostsList,
    #[serde(rename = "workspace/subscribe")]
    WorkspaceSubscribe,
    #[serde(rename = "workspace/unsubscribe")]
    WorkspaceUnsubscribe,
    #[serde(rename = "project/add")]
    ProjectAdd { path: HostPath },
    #[serde(rename = "project/remove")]
    ProjectRemove { id: String },
    #[serde(rename = "session/new")]
    SessionNew {
        project_id: Option<String>,
        cwd: Option<HostPath>,
        harness: Option<String>,
        model: Option<String>,
        effort: Option<String>,
    },
    #[serde(rename = "session/rename")]
    SessionRename { session: String, title: String },
    #[serde(rename = "session/delete")]
    SessionDelete { session: String },
    #[serde(rename = "session/subscribe")]
    SessionSubscribe { session: String },
    #[serde(rename = "session/unsubscribe")]
    SessionUnsubscribe { session: String },
    #[serde(rename = "session/command")]
    SessionCommand(session::Command),
    #[serde(rename = "git/request")]
    Git { action: String, cwd: HostPath, payload: Value },
    #[serde(rename = "files/read")]
    FilesRead { path: HostPath, highlight: bool },
    #[serde(rename = "files/write")]
    FilesWrite { path: HostPath, text: String },
    #[serde(rename = "files/list")]
    FilesList { path: HostPath },
    #[serde(rename = "files/upload")]
    FilesUpload { name: String, bytes_base64: String },
    #[serde(rename = "terminal/open")]
    TerminalOpen { cwd: HostPath, cols: u16, rows: u16 },
    #[serde(rename = "terminal/input")]
    TerminalInput { id: String, data_base64: String },
    #[serde(rename = "terminal/resize")]
    TerminalResize { id: String, cols: u16, rows: u16 },
    #[serde(rename = "terminal/close")]
    TerminalClose { id: String },
    #[serde(rename = "lsp/send")]
    LspSend { id: String, message: Value },
    #[serde(rename = "github/graphql")]
    GithubGraphql { query: String, vars: Value },
    #[serde(rename = "github/rest")]
    GithubRest { method: String, path: String, body: Option<Value> },
    #[serde(rename = "presence/update")]
    PresenceUpdate { active_session: Option<String> },
    #[serde(rename = "settings/get")]
    SettingsGet,
    #[serde(rename = "settings/update")]
    SettingsUpdate(Box<HostSettingsPatch>),
}

/// Host-to-client RPC replies.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
pub enum Reply {
    Ok,
    Welcome(Welcome),
    Hosts(Vec<PeerHost>),
    Workspace(WorkspaceSnapshot),
    Session(Box<session::Snapshot>),
    Entry(Box<Entry>),
    SessionCreated { id: String },
    Path(HostPath),
    FileText { text: String },
    Terminal(TerminalScreen),
    Settings(Box<HostSettings>),
    Json(Value),
}

/// Host-to-client unsolicited notifications.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "snake_case")]
pub enum HostNotification {
    WorkspaceChanged(WorkspaceSnapshot),
    Session(Box<session::Notification>),
    TerminalScreen(TerminalScreen),
    TerminalExited { id: String, code: Option<i32> },
    LspMessage { id: String, message: Value },
    ClientsChanged(Vec<ConnectedClient>),
    PeersChanged(Vec<PeerHost>),
    SettingsChanged(Box<HostSettings>),
}

/// Wire frame sent from client to host over WebSocket (or in-process channel).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ClientFrame {
    pub id: u64,
    #[serde(flatten)]
    pub call: Call,
}

/// Wire frame sent from host to client over WebSocket (or in-process channel).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostFrame {
    Response { id: u64, result: Result<Reply, Error> },
    Notification { notification: HostNotification },
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{ClientKind, PROTOCOL};

    #[test]
    fn client_and_host_frames_round_trip_through_json() {
        let frame = ClientFrame {
            id: 7,
            call: Call::HostHello(Hello { protocol: PROTOCOL, client: ClientKind::Web, capabilities: vec![], token: Some("tok".into()), device_name: None, peer_host_id: None }),
        };
        let encoded = serde_json::to_string(&frame).unwrap();
        let decoded: ClientFrame = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, frame);

        let reply = HostFrame::Response { id: 7, result: Err(Error::unauthorized("pair first")) };
        let encoded = serde_json::to_string(&reply).unwrap();
        let decoded: HostFrame = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, reply);
    }
}
