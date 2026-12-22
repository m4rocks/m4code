//! Shared persisted state types, SQLite store (`db`), settings, and usage limits.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

pub type Id = String;

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn new_id() -> Id {
    uuid::Uuid::new_v4().to_string()
}

pub mod db;
mod limits;
pub use limits::{RateLimit, UsageLimits};
mod settings;
pub use settings::{FollowUp, ScoutDisabled, ScoutModel, Settings, StoredSettings, TextGenerationModel, UsageDisplay};
