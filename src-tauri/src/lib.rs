//! m4code: one host that owns sessions, files, git, terminals and language servers, and a thin Tauri shell over it.
//! Module edges are checked by `scripts/module-edges.ts`: `protocol` does no I/O, nothing uses `shell`, and only
//! `shell` compiles against Tauri.

pub mod datadir;
pub mod files;
pub mod git;
pub mod github;
pub mod harness;
pub mod host;
pub mod logging;
pub mod lsp;
pub mod mcp;
pub mod platform;
pub mod protocol;
pub mod skills;
pub mod store;
pub mod terminal;
#[cfg(feature = "gui")]
pub mod shell;

#[cfg(test)]
mod ts_export;
