//! `git.*`: status, diffs, staging, commits, branches and pushes for a project (CONTRACT.md).

use std::sync::Arc;

use serde_json::Value;

use crate::host::Host;
use std::path::{Path, PathBuf};

use crate::protocol::{RpcError, ThreadSummary};

pub async fn call(_host: &Arc<Host>, method: &str, _params: Value) -> Result<Value, RpcError> {
    Err(super::unsupported(method))
}

pub async fn start_reviewer(_host: &Arc<Host>, _id: &str) -> Result<ThreadSummary, RpcError> {
    Err(super::unsupported("threads.review"))
}

pub async fn create_worktree(_main: &Path, _thread_id: &str) -> Result<PathBuf, String> {
    Err("Worktrees are not available yet.".into())
}
