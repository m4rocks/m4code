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
pub use settings::{FollowUp, Settings, StoredSettings, TextGenerationModel, UsageDisplay};

/// A GitHub issue or pull request attached to a session.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Attached {
    /// `owner/name` of a repository other than the session's project; `None` is the project's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    pub pull: bool,
    pub number: u32,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub state: Option<crate::github::model::State>,
}

/// Reads the current `Settings` from the SQLite database in `data_dir`, or returns defaults if absent.
pub fn read_settings(data_dir: &std::path::Path) -> Settings {
    let path = db::Db::path(data_dir);
    if !path.is_file() {
        return Settings::default();
    }
    db::Db::open(&path)
        .ok()
        .and_then(|db| db.setting("environment", "settings"))
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default()
}

pub(crate) fn keep_picked<T>(models: Vec<T>, picked: &[String], id: impl Fn(&T) -> &str) -> Vec<T> {
    if !models.iter().any(|m| picked.iter().any(|p| p == id(m))) {
        return models;
    }
    models.into_iter().filter(|m| picked.iter().any(|p| p == id(m))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_settings_reads_the_host_database() {
        let dir = tempfile::tempdir().unwrap();
        let db = db::Db::open(&db::Db::path(dir.path())).unwrap();
        let saved = Settings { chrome_default: true, auto_compact_threshold: 75, ..Settings::default() };
        db.set_setting("environment", "settings", &serde_json::to_value(&saved).unwrap());
        let loaded = read_settings(dir.path());
        assert!(loaded.chrome_default);
        assert_eq!(loaded.auto_compact_threshold, 75);
    }
}
