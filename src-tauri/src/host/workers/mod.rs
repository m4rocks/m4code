//! Background jobs and the file, git, schedule, skills and GitHub areas of the RPC surface.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;

mod extras;
mod files;
mod git;
mod scheduled;

use super::Host;
use crate::protocol::{ErrorCode, RpcError, ThreadSummary};

pub(crate) fn unsupported(method: &str) -> RpcError {
    RpcError::new(ErrorCode::Unsupported, format!("{method} is not available yet."))
}

pub async fn files(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    files::call(host, method, params).await
}

pub async fn git(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    git::call(host, method, params).await
}

pub async fn scheduled(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    scheduled::call(host, method, params).await
}

pub async fn extras(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    extras::call(host, method, params).await
}

pub async fn start_reviewer(host: &Arc<Host>, id: &str) -> Result<ThreadSummary, RpcError> {
    git::start_reviewer(host, id).await
}

pub async fn create_worktree(main: &Path, thread_id: &str) -> Result<PathBuf, String> {
    git::create_worktree(main, thread_id).await
}

/// The model for titles, commit messages and summaries: the cheapest of an available harness (D48).
pub fn side_job_model(settings: &crate::store::Settings) -> Option<crate::store::TextGenerationModel> {
    settings.text_generation_model.clone()
}

pub fn apply_limit_policy(host: &Arc<Host>, id: &str) {
    scheduled::apply_limit_policy(host, id)
}

/// Start the host's periodic jobs: snooze wake, schedule, limit recovery, attachment sweep, event pruning.
pub fn start(host: Arc<Host>) {
    scheduled::start(host)
}
