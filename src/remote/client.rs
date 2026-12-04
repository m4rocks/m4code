//! Native WebSocket client for connecting one desktop m4code to another m4code host over Tailscale (or loopback).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use futures::{SinkExt, StreamExt};
use m4code_protocol::host::{ClientKind, Hello, PROTOCOL, Welcome};
use m4code_protocol::rpc::{Call, ClientFrame, Error, HostFrame, HostNotification, Reply};
use m4code_protocol::workspace::WorkspaceSnapshot;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

use super::auth::write_private;

/// A paired remote desktop host saved on disk (`remote-hosts.json`, mode 0600).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairedHost {
    pub host_id: String,
    pub machine: String,
    pub origin: String,
    pub token: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PairedHostsFile {
    pub hosts: Vec<PairedHost>,
}

impl PairedHostsFile {
    pub fn path() -> PathBuf {
        crate::datadir::data_dir().join("remote-hosts.json")
    }

    pub fn load() -> Self {
        std::fs::read(Self::path())
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    pub fn save(&self) -> Result<(), String> {
        write_private(&Self::path(), self)
    }

    pub fn upsert(&mut self, host: PairedHost) {
        if let Some(existing) = self.hosts.iter_mut().find(|h| h.host_id == host.host_id || h.origin == host.origin) {
            *existing = host;
        } else {
            self.hosts.push(host);
        }
    }

    pub fn remove(&mut self, host_id: &str) {
        self.hosts.retain(|h| h.host_id != host_id);
    }
}

/// Convert an HTTP(S) host origin (`https://box.tail.ts.net:8734`) to its `/m4code` WebSocket URL.
pub fn ws_url(origin: &str) -> Result<String, String> {
    let base = origin.trim().trim_end_matches('/');
    if let Some(rest) = base.strip_prefix("https://") {
        Ok(format!("wss://{rest}/m4code"))
    } else if let Some(rest) = base.strip_prefix("http://") {
        Ok(format!("ws://{rest}/m4code"))
    } else {
        Err(format!("Invalid host origin: {origin}"))
    }
}

/// Probe `GET <origin>/m4code/info` to check whether a peer is running an m4code host.
pub async fn probe_host(origin: &str) -> Result<Welcome, String> {
    let url = format!("{}/m4code/info", origin.trim().trim_end_matches('/'));
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let body = resp.bytes().await.map_err(|e| e.to_string())?;
    serde_json::from_slice::<Welcome>(&body).map_err(|e| e.to_string())
}

/// Pair with a remote host using its single-use pairing code (`POST <origin>/api/v1/pair`).
pub async fn pair_with_host(origin: &str, code: &str, client_name: &str) -> Result<PairedHost, String> {
    let base = origin.trim().trim_end_matches('/');
    let info = probe_host(base).await?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| e.to_string())?;
    let payload = serde_json::json!({ "code": code.trim(), "name": client_name, "return_token": true }).to_string();
    let resp = client
        .post(format!("{base}/api/v1/pair"))
        .header("origin", base)
        .header("x-m4code-request", "1")
        .header("content-type", "application/json")
        .body(payload)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("Pairing failed: {body}"));
    }
    let body = resp.bytes().await.map_err(|e| e.to_string())?;
    let json: serde_json::Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    let token = json["token"]
        .as_str()
        .filter(|t| !t.is_empty())
        .ok_or_else(|| "Host did not return an auth token.".to_string())?
        .to_string();
    Ok(PairedHost {
        host_id: info.host,
        machine: info.machine,
        origin: base.to_string(),
        token,
    })
}

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Reply, Error>>>>>;

/// Live connection to a remote m4code host over WebSocket.
#[derive(Clone)]
pub struct RemoteClient {
    pub welcome: Welcome,
    #[allow(dead_code)]
    pub origin: String,
    tx: mpsc::Sender<ClientFrame>,
    next_id: Arc<AtomicU64>,
    pending: PendingMap,
}

/// Events emitted by a `RemoteClient` connection back to the GPUI workspace.
#[derive(Debug)]
pub enum RemoteEvent {
    Notification { host_id: String, notification: HostNotification },
    Disconnected { host_id: String },
}

impl RemoteClient {
    /// Connect to a remote host, complete `host/hello`, and start pumping frames and notifications.
    pub async fn connect(
        origin: &str,
        token: &str,
        events: mpsc::Sender<RemoteEvent>,
    ) -> Result<Self, String> {
        Self::connect_as(origin, token, None, None, events).await
    }

    /// Connect to a remote host identifying this desktop client by machine name and host id.
    pub async fn connect_as(
        origin: &str,
        token: &str,
        device_name: Option<String>,
        peer_host_id: Option<String>,
        events: mpsc::Sender<RemoteEvent>,
    ) -> Result<Self, String> {
        let url = ws_url(origin)?;
        let (mut ws, _) = tokio_tungstenite::connect_async(&url)
            .await
            .map_err(|e| format!("Could not connect to {url}: {e}"))?;

        // 1. Send `host/hello` as the very first frame.
        let hello = ClientFrame {
            id: 1,
            call: Call::HostHello(Hello {
                protocol: PROTOCOL,
                client: ClientKind::Desktop,
                capabilities: vec![],
                token: Some(token.to_string()),
                device_name,
                peer_host_id,
            }),
        };
        ws.send(Message::Text(serde_json::to_string(&hello).map_err(|e| e.to_string())?.into()))
            .await
            .map_err(|e| e.to_string())?;

        // 2. Wait for `Welcome`.
        let first = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .map_err(|_| "Timed out waiting for host/hello reply.".to_string())?
            .ok_or_else(|| "Host closed connection before hello.".to_string())?
            .map_err(|e| e.to_string())?;
        let text = first.into_text().map_err(|e| e.to_string())?;
        let frame: HostFrame = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        let welcome = match frame {
            HostFrame::Response { id: 1, result: Ok(Reply::Welcome(w)) } => w,
            HostFrame::Response { result: Err(e), .. } => return Err(e.message),
            _ => return Err("Unexpected reply to host/hello.".into()),
        };

        let (tx, mut rx) = mpsc::channel::<ClientFrame>(64);
        let pending: PendingMap = Arc::default();
        let pending_bg = pending.clone();
        let host_id = welcome.host.clone();

        tokio::spawn(async move {
            let (mut sink, mut stream) = ws.split();
            loop {
                tokio::select! {
                    outgoing = rx.recv() => {
                        let Some(frame) = outgoing else { break };
                        let Ok(text) = serde_json::to_string(&frame) else { continue };
                        if sink.send(Message::Text(text.into())).await.is_err() { break; }
                    }
                    incoming = stream.next() => {
                        let Some(Ok(msg)) = incoming else { break };
                        match msg {
                            Message::Text(text) => {
                                let Ok(host_frame) = serde_json::from_str::<HostFrame>(&text) else { continue };
                                match host_frame {
                                    HostFrame::Response { id, result } => {
                                        if let Some(waiter) = pending_bg.lock().unwrap().remove(&id) {
                                            let _ = waiter.send(result);
                                        }
                                    }
                                    HostFrame::Notification { notification } => {
                                        let _ = events.try_send(RemoteEvent::Notification { host_id: host_id.clone(), notification });
                                    }
                                }
                            }
                            Message::Ping(p) => {
                                let _ = sink.send(Message::Pong(p)).await;
                            }
                            Message::Close(_) => break,
                            _ => {}
                        }
                    }
                }
            }
            for (_, waiter) in pending_bg.lock().unwrap().drain() {
                let _ = waiter.send(Err(Error::failed("Host disconnected.")));
            }
            let _ = events.send(RemoteEvent::Disconnected { host_id }).await;
        });

        Ok(Self {
            welcome,
            origin: origin.trim().trim_end_matches('/').to_string(),
            tx,
            next_id: Arc::new(AtomicU64::new(2)),
            pending,
        })
    }

    /// Send an RPC call and await the host's typed `Reply`.
    pub async fn call(&self, call: Call) -> Result<Reply, Error> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (reply_tx, reply_rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, reply_tx);
        if self.tx.send(ClientFrame { id, call }).await.is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(Error::failed("Host connection closed."));
        }
        tokio::time::timeout(Duration::from_secs(30), reply_rx)
            .await
            .map_err(|_| {
                self.pending.lock().unwrap().remove(&id);
                Error::failed("RPC call timed out.")
            })?
            .map_err(|_| Error::failed("Host disconnected."))?
    }

    pub async fn subscribe_workspace(&self) -> Result<WorkspaceSnapshot, Error> {
        match self.call(Call::WorkspaceSubscribe).await? {
            Reply::Workspace(snap) => Ok(snap),
            _ => Err(Error::failed("Unexpected reply to workspace/subscribe.")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::auth::Auth;
    use crate::remote::server;
    use m4code_protocol::path::HostId;

    #[tokio::test]
    async fn pair_connect_subscribe_and_receive_notifications_over_loopback() {
        let tmp = tempfile::tempdir().unwrap();
        let auth = Arc::new(Mutex::new(Auth::load(tmp.path().join("auth.json"))));
        let code = auth.lock().unwrap().pair_code();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://127.0.0.1:{}", addr.port());

        let (rpc_tx, mut rpc_rx) = tokio::sync::mpsc::channel(8);
        let (notif_tx, _) = tokio::sync::broadcast::channel(16);
        let (_stop, stopped) = tokio::sync::watch::channel(false);
        let state = server::State::new(
            server::Config {
                origin: origin.clone(),
                extra_origins: vec![],
                host_id: "desktop-uuid".into(),
                machine: "desktop".into(),
                tailscale_login: None,
            },
            auth,
            Arc::default(),
            rpc_tx,
            notif_tx.clone(),
            stopped,
        );
        let app = server::router(state);
        let server_task = tokio::spawn(async move { let _ = axum::serve(listener, app).await; });

        // 1. Pair using the single-use code.
        let paired = pair_with_host(&origin, &code, "MacBook").await.unwrap();
        assert_eq!(paired.host_id, "desktop-uuid");
        assert_eq!(paired.machine, "desktop");
        assert_eq!(paired.token.len(), 64);

        // 2. Connect the native WebSocket client.
        let (events_tx, mut events_rx) = mpsc::channel(16);
        let client = RemoteClient::connect(&paired.origin, &paired.token, events_tx).await.unwrap();
        assert_eq!(client.welcome.machine, "desktop");

        // 3. Subscribe to workspace.
        let mock_host = tokio::spawn(async move {
            if let Some(job) = rpc_rx.recv().await {
                let _ = job.reply.send(Ok(Reply::Workspace(WorkspaceSnapshot {
                    seq: 1,
                    host: HostId::from("desktop-uuid"),
                    machine: "desktop".into(),
                    projects: vec![],
                    sessions: vec![],
                    clients: vec![],
                    peers: vec![],
                    usage: vec![],
                })));
            }
        });
        let snap = client.subscribe_workspace().await.unwrap();
        assert_eq!(snap.seq, 1);
        assert_eq!(snap.machine, "desktop");
        mock_host.await.unwrap();

        // 4. Receive live pushed notification.
        notif_tx.send(HostNotification::WorkspaceChanged(WorkspaceSnapshot {
            seq: 2,
            host: HostId::from("desktop-uuid"),
            machine: "desktop".into(),
            projects: vec![],
            sessions: vec![],
            clients: vec![],
            peers: vec![],
            usage: vec![],
        })).unwrap();
        let ev = tokio::time::timeout(Duration::from_secs(3), events_rx.recv()).await.unwrap().unwrap();
        assert!(matches!(ev, RemoteEvent::Notification { host_id, notification: HostNotification::WorkspaceChanged(w) } if host_id == "desktop-uuid" && w.seq == 2));

        server_task.abort();
    }
}
