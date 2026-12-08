//! `scheduled.*`: prompts that start sessions at a set time or on a repeat (CONTRACT.md).

use std::sync::Arc;

use serde_json::Value;

use crate::host::Host;
use crate::protocol::RpcError;

pub async fn call(_host: &Arc<Host>, method: &str, _params: Value) -> Result<Value, RpcError> {
    Err(super::unsupported(method))
}

/// Apply a thread's limit policy after it hit a usage limit: pause, resume when the window resets, or hand off.
pub fn apply_limit_policy(_host: &Arc<Host>, _id: &str) {}

/// Start the host's periodic jobs: snooze wake, schedule, limit recovery, attachment sweep, event pruning.
pub fn start(_host: Arc<Host>) {}
