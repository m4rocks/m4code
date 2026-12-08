//! One-shot import of the legacy app's `state.json`: projects and sessions. Never writes the source.

use std::sync::Arc;

use serde_json::Value;

use super::Host;
use crate::protocol::{ErrorCode, RpcError};

pub async fn call(_host: &Arc<Host>, method: &str, _params: Value) -> Result<Value, RpcError> {
    Err(RpcError::new(ErrorCode::Unsupported, format!("{method} is not available yet.")))
}
