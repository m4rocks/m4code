//! Terminals: a PTY per terminal on the host, streamed to clients as `terminal` events.

use std::sync::Arc;

use serde_json::Value;

use super::Host;
use crate::protocol::{ErrorCode, RpcError};

#[derive(Default)]
pub struct Terminals {}

pub async fn call(_host: &Arc<Host>, method: &str, _params: Value) -> Result<Value, RpcError> {
    Err(RpcError::new(ErrorCode::Unsupported, format!("{method} is not available yet.")))
}
