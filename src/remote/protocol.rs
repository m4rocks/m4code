//! The phone names a session and an intent; desktop selection and composer state never cross this boundary.
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const VERSION: u32 = 1;
pub type Reply = Result<Value, String>;

pub enum Query {
    Sessions,
    Session { id: String, before: Option<usize> },
    Worktrees { id: String },
    Entry { id: String, index: usize, generation: String },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Command {
    Send { text: String, follow_up: crate::store::FollowUp },
    Interrupt,
    ResumeQueue,
    Answer { question_id: uuid::Uuid, options: Vec<String>, text: Option<String>, decline: bool },
    Permission { permission: crate::harness::permission::Permission },
    Model { model: String, effort: Option<String> },
    Worktree { target: String, create: bool },
    Confirm { operation: String, accept: bool },
    AutoCompact { enabled: Option<bool> },
    PrecomputeCompact { enabled: bool },
    ContinueFresh,
    CommitPush,
    Pull,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Mutation {
    pub id: String,
    pub epoch: String,
    pub session_id: String,
    pub generation: String,
    pub command: Command,
}

pub enum Request {
    Read(Query),
    Mutate { device: String, mutation: Mutation },
    Operation { device: String, id: String },
}

pub struct Job {
    pub request: Request,
    pub reply: tokio::sync::oneshot::Sender<Reply>,
}

/// Avoid copying an unbounded transcript/tool result on GPUI's thread.
pub fn preview(text: &str, max: usize) -> String {
    let mut end = text.len().min(max);
    while !text.is_char_boundary(end) { end -= 1; }
    let mut out = text[..end].to_string();
    if end < text.len() { out.push_str("\n… (open details for more)"); }
    out
}
