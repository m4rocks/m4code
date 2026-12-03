//! One session over the protocol: the snapshot a client gets from `session/subscribe`, the notifications that follow
//! it, and the requests a client sends.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::path::HostPath;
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

/// Model option offered by a host, without exposing harness enums to clients.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelInfo {
    /// `<harness_key>:<model_id>`
    pub id: String,
    pub name: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refusal: Option<String>,
}

/// What `session/state` carries: everything about a session's progress and controls except the conversation entries.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct State {
    pub phase: Phase,
    pub working: bool,
    #[serde(default)]
    pub queue: Vec<QueuedPrompt>,
    #[serde(default)]
    pub waiting: bool,
    #[serde(default)]
    pub loading: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub idle: bool,
    #[serde(default)]
    pub turn: u64,
    #[serde(default)]
    pub background_work: bool,
    #[serde(default)]
    pub queue_held: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub permission_pending: bool,
    #[serde(default)]
    pub options_pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<ModelInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<(String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elapsed_ms: Option<u64>,
    #[serde(default)]
    pub compact_supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_compact: Option<bool>,
    #[serde(default)]
    pub auto_compact_effective: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub precompute_compact: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continue_refusal: Option<String>,
    #[serde(default)]
    pub git_available: bool,
    #[serde(default)]
    pub git_busy: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<HostPath>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestKind {
    Permission,
    Question,
}

/// One choice in a normalized permission or question prompt.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionOption {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

/// A normalized permission request, elicitation step, or ask-user question from the host.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Question {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub options: Vec<QuestionOption>,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default)]
    pub takes_own_answer: bool,
}

/// A permission request or question from the agent, waiting for any client's answer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Request {
    /// The host's id for it, not the agent's JSON-RPC id.
    pub id: String,
    pub kind: RequestKind,
    pub question: Question,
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
    /// Indices of entries whose tool output was truncated to keep the snapshot bounded; fetch full via `session/entry`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub truncated_entries: Vec<usize>,
}

/// What a host sends about a session after the snapshot. Each names its session and carries that session's next `seq`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params")]
pub enum Notification {
    /// An ACP `session/update`'s `update`, after the host's adapter rewrote it.
    #[serde(rename = "session/update")]
    Update { session: String, seq: u64, update: Value },
    #[serde(rename = "session/state")]
    State {
        session: String,
        seq: u64,
        #[serde(flatten)]
        state: State,
    },
    #[serde(rename = "session/request")]
    Request {
        session: String,
        seq: u64,
        #[serde(flatten)]
        request: Request,
    },
    /// A client answered the request, or the host withdrew it.
    #[serde(rename = "session/resolved")]
    Resolved { session: String, seq: u64, id: String },
    /// The conversation changed on the host; subscribed clients should refresh their snapshot.
    #[serde(rename = "session/resync")]
    Resync { session: String, seq: u64 },
}

impl Notification {
    pub fn seq(&self) -> u64 {
        match self {
            Self::Update { seq, .. }
            | Self::State { seq, .. }
            | Self::Request { seq, .. }
            | Self::Resolved { seq, .. }
            | Self::Resync { seq, .. } => *seq,
        }
    }

    pub fn session(&self) -> &str {
        match self {
            Self::Update { session, .. }
            | Self::State { session, .. }
            | Self::Request { session, .. }
            | Self::Resolved { session, .. }
            | Self::Resync { session, .. } => session,
        }
    }
}

/// How a prompt sent while the agent is busy should be delivered.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FollowUpMode {
    #[default]
    Queue,
    Steer,
}

/// What a client asks of a session. Every connected client may send any of them.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params")]
pub enum Command {
    /// Adds a prompt to the host's queue. Attachments are paths `files/upload` returned.
    #[serde(rename = "session/prompt")]
    Prompt {
        session: String,
        text: String,
        #[serde(default)]
        follow_up: FollowUpMode,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<HostPath>,
    },
    #[serde(rename = "session/cancel")]
    Cancel { session: String },
    #[serde(rename = "session/resume_queue")]
    ResumeQueue { session: String },
    #[serde(rename = "session/steer")]
    Steer { session: String, text: String },
    #[serde(rename = "session/set_mode")]
    SetMode { session: String, mode: String },
    #[serde(rename = "session/set_permission")]
    SetPermission { session: String, permission: String },
    #[serde(rename = "session/set_model")]
    SetModel {
        session: String,
        model: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
    },
    #[serde(rename = "session/set_config")]
    SetConfig { session: String, id: String, value: String },
    /// Answers a normalized permission or question request. The first answer wins.
    #[serde(rename = "session/answer")]
    Answer {
        session: String,
        request: String,
        #[serde(default)]
        options: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(default)]
        decline: bool,
    },
    #[serde(rename = "session/entry")]
    Entry { session: String, index: usize },
    #[serde(rename = "session/worktree")]
    Worktree { session: String, target: HostPath, create: bool },
    #[serde(rename = "session/auto_compact")]
    AutoCompact { session: String, enabled: Option<bool> },
    #[serde(rename = "session/precompute_compact")]
    PrecomputeCompact { session: String, enabled: bool },
    #[serde(rename = "session/continue_fresh")]
    ContinueFresh { session: String },
    #[serde(rename = "session/commit_push")]
    CommitPush { session: String },
    #[serde(rename = "session/pull")]
    Pull { session: String },
}

impl Command {
    pub fn session(&self) -> &str {
        match self {
            Self::Prompt { session, .. }
            | Self::Cancel { session }
            | Self::ResumeQueue { session }
            | Self::Steer { session, .. }
            | Self::SetMode { session, .. }
            | Self::SetPermission { session, .. }
            | Self::SetModel { session, .. }
            | Self::SetConfig { session, .. }
            | Self::Answer { session, .. }
            | Self::Entry { session, .. }
            | Self::Worktree { session, .. }
            | Self::AutoCompact { session, .. }
            | Self::PrecomputeCompact { session, .. }
            | Self::ContinueFresh { session }
            | Self::CommitPush { session }
            | Self::Pull { session } => session,
        }
    }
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

    /// Takes in the next notification. Returns the first conversation entry that changed, as `Thread::apply` does.
    /// One the mirror already has changes nothing. One past the next is a `Gap`, and the mirror is then unchanged.
    pub fn apply(&mut self, notification: &Notification) -> Result<Option<usize>, Gap> {
        let expected = self.snapshot.seq + 1;
        let got = notification.seq();
        if got < expected {
            return Ok(None);
        }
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
            Notification::Resync { .. } => return Err(Gap { expected, got: got.saturating_add(1) }),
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
            let notification = Notification::Update { session: "s1".into(), seq: host.snapshot.seq + 1, update: update.clone() };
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
        assert_eq!(client, host, "the whole snapshot, streaming state included");
        assert_eq!(client.snapshot.thread.entries.last(), Some(&crate::thread::Entry::Agent("The lockfile is stale.".into())));
        assert_eq!(client.snapshot.thread.title.as_deref(), Some("Build fix"));
        assert_eq!(client.snapshot.thread.context, Some((1200, 200000)));
        assert_eq!(client.snapshot.thread.tool_at("t1"), Some(2), "the tool index is rebuilt after a snapshot");
    }

    #[test]
    fn a_skipped_notification_is_a_gap_and_a_repeated_one_is_ignored() {
        let mut mirror = Mirror::default();
        let first = Notification::Update { session: "s1".into(), seq: 1, update: chunk("user_message_chunk", "hi", "u1") };
        mirror.apply(&first).unwrap();
        let before = mirror.clone();
        let late = Notification::Update { session: "s1".into(), seq: 3, update: chunk("agent_message_chunk", "lost", "a1") };
        assert_eq!(mirror.apply(&late), Err(Gap { expected: 2, got: 3 }));
        assert_eq!(mirror, before);
        assert_eq!(mirror.apply(&first), Ok(None));
        assert_eq!(mirror, before, "a repeat doesn't add the message twice");
    }

    #[test]
    fn requests_stay_open_until_resolved() {
        let mut mirror = Mirror::default();
        let request = Request {
            id: "r1".into(),
            kind: RequestKind::Permission,
            question: Question { id: "r1".into(), title: "Allow tool?".into(), options: vec![], multi_select: false, takes_own_answer: false },
        };
        mirror.apply(&Notification::Request { session: "s1".into(), seq: 1, request: request.clone() }).unwrap();
        assert_eq!(mirror.snapshot.requests, vec![request]);
        mirror.apply(&Notification::Resolved { session: "s1".into(), seq: 2, id: "r1".into() }).unwrap();
        assert!(mirror.snapshot.requests.is_empty());
    }

    #[test]
    fn messages_match_the_documented_shape() {
        let state = Notification::State {
            session: "s1".into(),
            seq: 4,
            state: State { phase: Phase::Ready, working: true, queue: vec![QueuedPrompt { id: "q1".into(), text: "next".into() }], ..Default::default() },
        };
        let encoded = serde_json::to_value(&state).unwrap();
        assert_eq!(encoded["method"], "session/state");
        assert_eq!(encoded["params"]["session"], "s1");
        assert_eq!(encoded["params"]["seq"], 4);
        assert_eq!(encoded["params"]["phase"], "ready");
        assert_eq!(encoded["params"]["working"], true);

        let request = Notification::Request {
            session: "s1".into(),
            seq: 5,
            request: Request {
                id: "r1".into(),
                kind: RequestKind::Question,
                question: Question { id: "r1".into(), title: "Pick one".into(), options: vec![], multi_select: false, takes_own_answer: true },
            },
        };
        let req_json = serde_json::to_value(&request).unwrap();
        assert_eq!(req_json["method"], "session/request");
        assert_eq!(req_json["params"]["kind"], "question");
        assert_eq!(req_json["params"]["question"]["title"], "Pick one");

        let cancel = Command::Cancel { session: "s1".into() };
        assert_eq!(serde_json::to_value(&cancel).unwrap(), json!({ "method": "session/cancel", "params": { "session": "s1" } }));
        let prompt: Command = serde_json::from_value(json!({ "method": "session/prompt", "params": { "session": "s1", "text": "go" } })).unwrap();
        assert_eq!(prompt, Command::Prompt { session: "s1".into(), text: "go".into(), follow_up: FollowUpMode::Queue, attachments: vec![] });
        let answer = Command::Answer { session: "s1".into(), request: "r1".into(), options: vec!["allow".into()], text: None, decline: false };
        let back: Command = serde_json::from_value(serde_json::to_value(&answer).unwrap()).unwrap();
        assert_eq!(back, answer);
    }
}
