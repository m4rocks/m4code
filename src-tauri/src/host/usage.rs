//! Usage windows, pace and spend (issue M5).

use std::sync::Arc;

use serde_json::Value;

use super::Host;
use crate::protocol::{ErrorCode, RpcError, UsageWindow};

pub fn windows(_host: &Host) -> Vec<UsageWindow> {
    vec![]
}

pub async fn call(_host: &Arc<Host>, method: &str, _params: Value) -> Result<Value, RpcError> {
    Err(RpcError::new(ErrorCode::Unsupported, format!("{method} is not available yet.")))
}
