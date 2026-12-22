//! Background jobs and the file, git, skills and GitHub areas of the RPC surface.

use std::path::PathBuf;

use serde::de::DeserializeOwned;
use serde_json::Value;

pub(super) mod architecture;
mod extras;
pub(super) mod files;
mod git;
mod github_pane;
mod harnesses;
pub(super) mod jobs;
mod platform;

pub(super) use architecture::call as architecture;
pub(super) use extras::{call as extras, sync_skills_background as sync_skills};
pub(super) use files::call as files;
pub(super) use git::{call as git, create_worktree};
pub(super) use github_pane::call as github;
pub(super) use harnesses::{call as harnesses, invalidate_auth_cache as invalidate_harness_auth};
pub(super) use jobs::{apply_limit_policy, send_prompt, start};
pub(super) use platform::call as platform;

use super::Host;
use crate::protocol::{ErrorCode, RpcError};

pub(crate) fn unsupported(method: &str) -> RpcError {
    RpcError::new(ErrorCode::Unsupported, format!("{method} is not available yet."))
}

/// The model for titles, commit messages and summaries: the cheapest of an available harness (D48).
pub fn side_job_model(settings: &crate::store::Settings) -> Option<crate::store::TextGenerationModel> {
    settings.text_generation_model.clone()
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))
}

fn not_found(what: &str) -> RpcError {
    RpcError::new(ErrorCode::NotFound, format!("No such {what}."))
}

/// A folder a client may work in, as an absolute path.
fn folder(host: &Host, cwd: &str) -> Result<PathBuf, RpcError> {
    let path = std::path::absolute(cwd).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("{cwd}: {e}")))?;
    if !host.allowed_path(&path) {
        return Err(RpcError::new(ErrorCode::Forbidden, format!("{} is outside the folders this host may work in.", path.display())));
    }
    if !path.is_dir() {
        return Err(RpcError::new(ErrorCode::NotFound, format!("{} is not a folder.", path.display())));
    }
    Ok(path)
}

/// Blocking work (git, `gh`, the disk, a CLI), off the runtime's threads.
async fn blocking<T: Send + 'static, E: Into<RpcError> + Send + 'static>(job: impl FnOnce() -> Result<T, E> + Send + 'static) -> Result<T, RpcError> {
    tokio::task::spawn_blocking(job).await?.map_err(Into::into)
}
