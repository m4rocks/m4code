//! The conversation model lives in `m4code_protocol::thread`, so clients and hosts share it. This module adds
//! the host's side: saving entries to the data folder.

use std::path::PathBuf;

pub use m4code_protocol::thread::*;

/// Where m4code persists a session's conversation entries so harnesses that resume without replaying (such as
/// Antigravity) and sessions reconnecting after a restart never open blank.
fn entries_path(record_id: &str) -> PathBuf {
    crate::datadir::data_dir().join("threads").join(format!("{}.json", crate::datadir::safe_file_stem(record_id)))
}

mod persistence;
pub use persistence::{save_entries, clear_entries, load_entries, flush_entries, has_saved_conversation};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entries_roundtrip_on_disk() {
        let _dirs = crate::datadir::use_throwaway_folders();
        let entries = vec![
            Entry::User("hello".into()),
            Entry::Thought("thinking".into()),
            Entry::Tool(ToolCall {
                id: "t1".into(),
                title: "Read a.rs".into(),
                kind: "read".into(),
                status: ToolStatus::Done,
                content: vec![ToolContent::Text("ok".into())],
                details: Default::default(),
                locations: vec![(PathBuf::from("a.rs"), Some(10))],
                subagent: Some("general-purpose".into()),
                background: false,
            }),
            Entry::Agent("hi there".into()),
        ];
        save_entries("test-roundtrip-session", &entries);
        assert_eq!(load_entries("test-roundtrip-session"), entries);
        clear_entries("test-roundtrip-session").unwrap();
        assert!(load_entries("test-roundtrip-session").is_empty());
        clear_entries("test-roundtrip-session").unwrap();
    }
}
