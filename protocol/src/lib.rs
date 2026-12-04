//! The messages between an m4code client and a host, as `docs/design/remote-protocol.md` describes them. No GPUI and
//! no I/O here: the desktop app, its host and the browser build all use these types.

pub mod host;
pub mod path;
pub mod rpc;
pub mod session;
pub mod settings;
pub mod thread;
pub mod workspace;
