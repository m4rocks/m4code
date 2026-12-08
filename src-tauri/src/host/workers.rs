//! Background jobs and the file, git, schedule, skills and GitHub areas of the RPC surface.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;

use super::Host;
use crate::protocol::{ErrorCode, RpcError, ThreadSummary};

fn unsupported(method: &str) -> RpcError {
    RpcError::new(ErrorCode::Unsupported, format!("{method} is not available yet."))
}

pub async fn files(_host: &Arc<Host>, method: &str, _params: Value) -> Result<Value, RpcError> {
    Err(unsupported(method))
}

pub async fn git(_host: &Arc<Host>, method: &str, _params: Value) -> Result<Value, RpcError> {
    Err(unsupported(method))
}

pub async fn scheduled(_host: &Arc<Host>, method: &str, _params: Value) -> Result<Value, RpcError> {
    Err(unsupported(method))
}

pub async fn extras(_host: &Arc<Host>, method: &str, _params: Value) -> Result<Value, RpcError> {
    Err(unsupported(method))
}

pub async fn start_reviewer(_host: &Arc<Host>, _id: &str) -> Result<ThreadSummary, RpcError> {
    Err(unsupported("threads.review"))
}

pub async fn create_worktree(_main: &Path, _thread_id: &str) -> Result<PathBuf, String> {
    Err("Worktrees are not available yet.".into())
}

/// The model for titles, commit messages and summaries: the cheapest of an available harness (D48).
pub fn side_job_model(settings: &crate::store::Settings) -> Option<crate::store::TextGenerationModel> {
    settings.text_generation_model.clone()
}

pub fn apply_limit_policy(_host: &Arc<Host>, _id: &str) {}

/// Start the host's periodic jobs: snooze wake, schedule, limit recovery, attachment sweep, event pruning.
pub fn start(_host: Arc<Host>) {}
