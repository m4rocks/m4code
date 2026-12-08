//! `git.*`: status, diffs, staging, commits, branches and pushes for a project (CONTRACT.md).

use std::sync::Arc;

use serde_json::Value;

use crate::host::Host;
use crate::protocol::RpcError;

pub async fn call(_host: &Arc<Host>, method: &str, _params: Value) -> Result<Value, RpcError> {
    Err(super::unsupported(method))
}
