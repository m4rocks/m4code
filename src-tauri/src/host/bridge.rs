//! Answers requests from the MCP helper (`m4code --mcp-title`), which files them under `<data>/bridge/req`.

use std::sync::Arc;

use super::Host;

pub fn start(_host: Arc<Host>) {}
