//! A session has one writer. Other devices can retain its revisions and propose triage changes.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::ThreadSummary;

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Replica {
    pub host_id: String,
    pub host_name: String,
    pub id: String,
    pub version: i64,
    pub guard: i64,
    pub content_version: i64,
    /// Rewinding invalidates all preceding conversation snapshots.
    pub floor: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub continued_from: Option<ContinuationSource>,
    /// A deletion is final. A missing row in a page of results says nothing about deletion.
    pub summary: Option<ThreadSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub decision: Option<ArchiveChange>,
    pub project_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub checkpoint: Option<ConversationCheckpoint>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConversationCheckpoint {
    pub version: i64,
    pub saved_at: i64,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub dirty: Option<bool>,
    /// SHA-256 of each successive UTF-8 slice of the serialized conversation.
    pub blocks: Vec<String>,
    /// Only the browser cache embeds the blocks. Hosts share them by digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub chunks: Option<Vec<String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveChange {
    pub host_id: String,
    pub id: String,
    pub guard: i64,
    pub order: i64,
    pub op: String,
    pub archived_at: Option<i64>,
    pub last_activity: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ContinuationSource {
    pub host_id: String,
    pub id: String,
    pub version: i64,
}
