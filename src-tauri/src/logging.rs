//! Logs stay local (D37): NDJSON under `<data>/logs/`, one file per process kind, the previous run kept as `.1`.

use std::path::Path;

pub fn init(data: &Path, kind: &str) {
    let dir = data.join("logs");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join(format!("{kind}.ndjson"));
    if path.metadata().is_ok_and(|m| m.len() > 5 * 1024 * 1024) {
        let _ = std::fs::rename(&path, dir.join(format!("{kind}.1.ndjson")));
    }
    let Ok(file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) else { return };
    let filter = tracing_subscriber::EnvFilter::try_from_env("M4CODE_LOG").unwrap_or_else(|_| "info".into());
    let _ = tracing_subscriber::fmt().json().with_writer(std::sync::Mutex::new(file)).with_env_filter(filter).try_init();
}
