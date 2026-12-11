//! The bundled Claude Agent SDK helper (`claude-sdk/` -> `helper.mjs`), embedded in the binary and written to the
//! data folder so every Claude session runs it through Node without needing `claude-agent-acp`.

use std::path::{Path, PathBuf};

use crate::harness::Server;

const HELPER_SOURCE: &str = include_str!("helper.mjs");

/// Write the bundled helper into a content-hashed folder inside m4code's data dir, leaving matching files untouched so
/// dev and release builds never overwrite each other.
pub fn install() -> std::io::Result<PathBuf> {
    install_into(&crate::datadir::data_dir(), "claude-sdk", HELPER_SOURCE)
}

pub fn install_into(data: &Path, prefix: &str, source: &str) -> std::io::Result<PathBuf> {
    let dir = data.join(folder_name(prefix, source));
    let path = dir.join("helper.mjs");
    if std::fs::read_to_string(&path).ok().as_deref() != Some(source) {
        crate::datadir::write_atomic(&path, source)?;
    }
    Ok(path)
}

/// Locate Node and the installed helper script.
pub fn server() -> Result<Server, String> {
    let node = super::super::find("node").ok_or(
        "Node.js was not found on PATH. Install Node.js 22+ to run Claude Code sessions.",
    )?;
    let helper = install().map_err(|e| format!("Could not prepare the Claude Agent SDK helper: {e}"))?;
    Ok((node, vec![helper.to_string_lossy().into_owned()]))
}

/// Content-addressed folder name (FNV-1a, stable across Rust versions).
fn folder_name(prefix: &str, source: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in source.bytes() {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3);
    }
    format!("{prefix}-{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_builds_with_different_helpers_use_different_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let a = install_into(tmp.path(), "claude-sdk", "console.log('a');").unwrap();
        let b = install_into(tmp.path(), "claude-sdk", "console.log('b');").unwrap();
        assert_ne!(a, b);
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "console.log('a');");
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "console.log('b');");
    }

    #[test]
    fn identical_helper_is_not_rewritten() {
        let tmp = tempfile::tempdir().unwrap();
        let first = install_into(tmp.path(), "claude-sdk", "same").unwrap();
        let written = std::fs::metadata(&first).unwrap().modified().unwrap();
        let again = install_into(tmp.path(), "claude-sdk", "same").unwrap();
        assert_eq!(first, again);
        assert_eq!(std::fs::metadata(&again).unwrap().modified().unwrap(), written);
    }
}
