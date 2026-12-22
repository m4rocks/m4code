//! Background jobs and the file, git, skills and GitHub areas of the RPC surface.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;

pub(super) mod architecture;
mod extras;
pub(super) mod files;
mod git;
mod github_pane;
mod harnesses;
pub(super) mod jobs;
pub(super) use jobs::send_prompt;
mod platform;

use super::Host;
use crate::protocol::{ErrorCode, RpcError};

pub(crate) fn unsupported(method: &str) -> RpcError {
    RpcError::new(ErrorCode::Unsupported, format!("{method} is not available yet."))
}

pub async fn files(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    files::call(host, method, params).await
}

pub async fn architecture(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    architecture::call(host, method, params).await
}

pub async fn git(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    git::call(host, method, params).await
}

pub async fn extras(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    extras::call(host, method, params).await
}

pub async fn github(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    github_pane::call(host, method, params).await
}

pub async fn harnesses(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    harnesses::call(host, method, params).await
}

pub async fn platform(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    platform::call(host, method, params).await
}

pub async fn create_worktree(main: &Path, thread_id: &str) -> Result<PathBuf, String> {
    git::create_worktree(main, thread_id).await
}

/// The model for titles, commit messages and summaries: the cheapest of an available harness (D48).
pub fn side_job_model(settings: &crate::store::Settings) -> Option<crate::store::TextGenerationModel> {
    settings.text_generation_model.clone()
}

pub fn apply_limit_policy(host: &Arc<Host>, id: &str) {
    jobs::apply_limit_policy(host, id)
}

pub fn sync_skills(host: Arc<Host>, extra: Option<crate::harness::Harness>) {
    extras::sync_skills_background(host, extra);
}

pub fn invalidate_harness_auth(harness: Option<crate::harness::Harness>) {
    harnesses::invalidate_auth_cache(harness);
}

/// Start the host's periodic jobs: snooze wake, limit recovery, attachment sweep, event pruning.
pub fn start(host: Arc<Host>) {
    jobs::start(host)
}
