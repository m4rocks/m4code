//! One session over the protocol: the snapshot a client gets from `session/subscribe`, the notifications that follow
//! it, and the requests a client sends.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::thread::Thread;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    #[default]
    Starting,
    Ready,
    Ended,
}

/// A prompt waiting in the host's queue.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueuedPrompt {
    pub id: String,
    pub text: String,
}

/// What `session/state` carries: everything about a session's progress except the conversation.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct State {
    pub phase: Phase,
    pub working: bool,
    pub queue: Vec<QueuedPrompt>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestKind {
    Permission,
    Question,
}

/// A permission request or question from the agent, waiting for any client's answer.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Request {
    /// The host's id for it, not the agent's JSON-RPC id.
    pub id: String,
    pub kind: RequestKind,
    /// The ACP request's params, unchanged.
    pub params: Value,
}

/// `session/subscribe`'s result.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Snapshot {
    /// The sequence number of the last change the snapshot includes.
    pub seq: u64,
    pub thread: Thread,
    #[serde(flatten)]
    pub state: State,
    pub requests: Vec<Request>,
}

/// What a host sends about a session after the snapshot. Each carries the next `seq`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params")]
pub enum Notification {
    /// An ACP `session/update`'s `update`, after the host's adapter rewrote it.
    #[serde(rename = "session/update")]
    Update { seq: u64, update: Value },
    #[serde(rename = "session/state")]
    State {
        seq: u64,
        #[serde(flatten)]
        state: State,
    },
    #[serde(rename = "session/request")]
    Request {
        seq: u64,
        #[serde(flatten)]
        request: Request,
    },
    /// A client answered the request, or the host withdrew it.
    #[serde(rename = "session/resolved")]
    Resolved { seq: u64, id: String },
}

impl Notification {
    pub fn seq(&self) -> u64 {
        match self {
            Self::Update { seq, .. } | Self::State { seq, .. } | Self::Request { seq, .. } | Self::Resolved { seq, .. } => *seq,
        }
    }
}

/// What a client asks of a session. Every connected client may send any of them.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params")]
pub enum Command {
    /// Adds a prompt to the host's queue. Attachments are paths `files/upload` returned.
    #[serde(rename = "session/prompt")]
    Prompt {
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<PathBuf>,
    },
    #[serde(rename = "session/cancel")]
    Cancel,
    #[serde(rename = "session/steer")]
    Steer { text: String },
    #[serde(rename = "session/set_mode")]
    SetMode { mode: String },
    #[serde(rename = "session/set_model")]
    SetModel {
        model: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
    },
    #[serde(rename = "session/set_config")]
    SetConfig { id: String, value: String },
    /// Answers a request with the result the agent gets. The first answer wins.
    #[serde(rename = "session/answer")]
    Answer { request: String, result: Value },
}

/// A notification arrived out of order: the client's copy is stale and it must subscribe again.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Gap {
    pub expected: u64,
    pub got: u64,
}

/// A client's copy of a session, built from a snapshot and kept current by notifications. The host keeps one too and
/// applies each notification to it before sending it, so a later snapshot matches what clients hold.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Mirror {
    pub snapshot: Snapshot,
}

impl Mirror {
    pub fn new(snapshot: Snapshot) -> Self {
        Self { snapshot }
    }

    /// Takes in the next notification. Returns the first conversation entry that changed, as `Thread::apply` does,
    /// or a `Gap` when it isn't the next one; the mirror is then unchanged.
    pub fn apply(&mut self, notification: &Notification) -> Result<Option<usize>, Gap> {
        let expected = self.snapshot.seq + 1;
        let got = notification.seq();
        if got != expected {
            return Err(Gap { expected, got });
        }
        self.snapshot.seq = got;
        Ok(match notification {
            Notification::Update { update, .. } => self.snapshot.thread.apply(update),
            Notification::State { state, .. } => {
                self.snapshot.state = state.clone();
                None
            }
            Notification::Request { request, .. } => {
                self.snapshot.requests.push(request.clone());
                None
            }
            Notification::Resolved { id, .. } => {
                self.snapshot.requests.retain(|request| &request.id != id);
                None
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn chunk(kind: &str, text: &str, message: &str) -> Value {
        json!({ "sessionUpdate": kind, "messageId": message, "content": { "type": "text", "text": text } })
    }

    fn updates() -> Vec<Value> {
        vec![
            chunk("user_message_chunk", "Fix the build", "u1"),
            chunk("agent_message_chunk", "Looking", "a1"),
            json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Read Cargo.toml", "kind": "read", "status": "in_progress" }),
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed" }),
            chunk("agent_message_chunk", "The lock", "a2"),
            chunk("agent_message_chunk", "file is stale.", "a2"),
            json!({ "sessionUpdate": "session_info_update", "title": "Build fix" }),
            json!({ "sessionUpdate": "usage_update", "used": 1200, "size": 200000 }),
        ]
    }

    /// The host's copy and a client that subscribed partway must end up with the same thread.
    #[test]
    fn a_client_that_joins_mid_message_ends_up_with_the_hosts_thread() {
        let updates = updates();
        let mut host = Mirror::default();
        let mut client: Option<Mirror> = None;
        for (at, update) in updates.iter().enumerate() {
            let notification = Notification::Update { seq: host.snapshot.seq + 1, update: update.clone() };
            host.apply(&notification).unwrap();
            if let Some(client) = &mut client {
                let wire: Notification = serde_json::from_value(serde_json::to_value(&notification).unwrap()).unwrap();
                client.apply(&wire).unwrap();
            }
            // Join between the two pieces of message a2, so the snapshot must carry the message being written.
            if at == 4 {
                let wire = serde_json::to_string(&host.snapshot).unwrap();
                client = Some(Mirror::new(serde_json::from_str(&wire).unwrap()));
            }
        }
        let client = client.unwrap();
        assert_eq!(client.snapshot.thread.entries, host.snapshot.thread.entries);
        assert_eq!(client.snapshot.thread.entries.last(), Some(&crate::thread::Entry::Agent("The lockfile is stale.".into())));
        assert_eq!(client.snapshot.thread.title.as_deref(), Some("Build fix"));
        assert_eq!(client.snapshot.thread.context, Some((1200, 200000)));
        assert_eq!(client.snapshot.thread.tool_at("t1"), Some(2), "the tool index is rebuilt after a snapshot");
    }

    #[test]
    fn a_skipped_notification_is_a_gap_and_changes_nothing() {
        let mut mirror = Mirror::default();
        mirror.apply(&Notification::Update { seq: 1, update: chunk("user_message_chunk", "hi", "u1") }).unwrap();
        let before = mirror.clone();
        let late = Notification::Update { seq: 3, update: chunk("agent_message_chunk", "lost", "a1") };
        assert_eq!(mirror.apply(&late), Err(Gap { expected: 2, got: 3 }));
        assert_eq!(mirror, before);
        let repeat = Notification::Resolved { seq: 1, id: "r".into() };
        assert_eq!(mirror.apply(&repeat), Err(Gap { expected: 2, got: 1 }));
    }

    #[test]
    fn requests_stay_open_until_resolved() {
        let mut mirror = Mirror::default();
        let request = Request { id: "r1".into(), kind: RequestKind::Permission, params: json!({ "options": [] }) };
        mirror.apply(&Notification::Request { seq: 1, request: request.clone() }).unwrap();
        assert_eq!(mirror.snapshot.requests, vec![request]);
        mirror.apply(&Notification::Resolved { seq: 2, id: "r1".into() }).unwrap();
        assert!(mirror.snapshot.requests.is_empty());
    }

    #[test]
    fn messages_match_the_documented_shape() {
        let state = Notification::State {
            seq: 4,
            state: State { phase: Phase::Ready, working: true, queue: vec![QueuedPrompt { id: "q1".into(), text: "next".into() }] },
        };
        assert_eq!(serde_json::to_value(&state).unwrap(), json!({
            "method": "session/state",
            "params": { "seq": 4, "phase": "ready", "working": true, "queue": [{ "id": "q1", "text": "next" }] },
        }));
        let request = Notification::Request { seq: 5, request: Request { id: "r1".into(), kind: RequestKind::Question, params: json!({}) } };
        assert_eq!(serde_json::to_value(&request).unwrap(), json!({
            "method": "session/request", "params": { "seq": 5, "id": "r1", "kind": "question", "params": {} },
        }));
        assert_eq!(serde_json::to_value(Command::Cancel).unwrap(), json!({ "method": "session/cancel" }));
        let prompt: Command = serde_json::from_value(json!({ "method": "session/prompt", "params": { "text": "go" } })).unwrap();
        assert_eq!(prompt, Command::Prompt { text: "go".into(), attachments: vec![] });
        let answer = Command::Answer { request: "r1".into(), result: json!({ "outcome": "allow" }) };
        let back: Command = serde_json::from_value(serde_json::to_value(&answer).unwrap()).unwrap();
        assert_eq!(back, answer);
    }
}
