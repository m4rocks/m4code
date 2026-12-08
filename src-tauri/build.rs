//! With the `gui` feature, Tauri generates its context (config, icons, capabilities). The headless host needs nothing.

fn main() {
    #[cfg(feature = "gui")]
    tauri_build::build();
}
