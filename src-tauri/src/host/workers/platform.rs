//! `platform.*`: opening a folder in the machine's file manager, and opening it in the editor the settings name
//! (CONTRACT.md). The old app did this in-process; a client that is only a browser asks the host.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;

use crate::host::Host;
use crate::platform::{self, Editor};
use crate::protocol::{EditorChoice, ErrorCode, RpcError};

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "platform.editors" => Ok(serde_json::to_value(editors(host))?),
        "platform.reveal" => reveal(host, params),
        "platform.openEditor" => open_editor(host, params),
        other => Err(super::unsupported(other)),
    }
}

// ---- editors ----------------------------------------------------------------------------------------------------

/// Every editor "Open in …" can launch, which are on this machine, and the one a click would use.
fn editors(host: &Host) -> Vec<EditorChoice> {
    let preferred = preferred_editor(host);
    Editor::ALL
        .iter()
        .map(|editor| EditorChoice {
            id: id_of(*editor).into(),
            label: editor.short().into(),
            available: editor.locate().is_some(),
            preferred: preferred == Some(*editor),
        })
        .collect()
}

/// The editor the settings name, else the first one installed.
fn preferred_editor(host: &Host) -> Option<Editor> {
    host.settings()
        .editor
        .filter(|editor| editor.locate().is_some())
        .or_else(|| Editor::ALL.into_iter().find(|editor| editor.locate().is_some()))
}

fn id_of(editor: Editor) -> &'static str {
    match editor {
        Editor::VsCode => "vscode",
        Editor::Zed => "zed",
    }
}

fn from_id(id: &str) -> Option<Editor> {
    match id {
        "vscode" => Some(Editor::VsCode),
        "zed" => Some(Editor::Zed),
        _ => None,
    }
}

// ---- opening ----------------------------------------------------------------------------------------------------

#[derive(Deserialize)]
struct Target {
    path: String,
}

fn folder(host: &Host, path: &str) -> Result<PathBuf, RpcError> {
    let folder = PathBuf::from(path);
    if !folder.is_dir() {
        return Err(RpcError::new(ErrorCode::NotFound, format!("{path} is not a folder on this machine.")));
    }
    if !host.allowed_path(&folder) {
        return Err(RpcError::new(ErrorCode::Forbidden, "That folder is outside the folders m4code may read."));
    }
    Ok(folder)
}

/// Show the folder in the machine's file manager.
fn reveal(host: &Host, params: Value) -> Result<Value, RpcError> {
    let Target { path } = serde_json::from_value(params)
        .map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))?;
    let folder = folder(host, &path)?;
    file_manager(&folder).map_err(|e| RpcError::new(ErrorCode::Failed, format!("Could not open the folder: {e}")))?;
    Ok(Value::Null)
}

/// Open the folder in the editor the settings name, remembering the one asked for.
fn open_editor(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Open {
        path: String,
        editor: Option<String>,
    }
    let Open { path, editor } = serde_json::from_value(params)
        .map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))?;
    let folder = folder(host, &path)?;
    let chosen = match editor.as_deref() {
        None => preferred_editor(host),
        Some(id) => match from_id(id) {
            Some(editor) => Some(editor),
            None => return Err(RpcError::new(ErrorCode::BadRequest, format!("There is no editor called {id}."))),
        },
    };
    let editor = chosen.ok_or_else(|| {
        RpcError::new(ErrorCode::Unsupported, "No editor was found on this machine; install VS Code or Zed.")
    })?;
    editor.open(&folder).map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
    if host.settings().editor != Some(editor) {
        host.set_setting("editor", serde_json::to_value(editor)?)
            .map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
    }
    Ok(Value::Null)
}

fn file_manager(folder: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let launched = platform::spawn_detached(Path::new("/usr/bin/open"), &[folder.as_os_str()]);
    #[cfg(target_os = "windows")]
    let launched = platform::spawn_detached(Path::new("explorer.exe"), &[folder.as_os_str()]);
    #[cfg(all(unix, not(target_os = "macos")))]
    let launched = platform::spawn_detached(Path::new("xdg-open"), &[folder.as_os_str()]);
    #[cfg(not(any(unix, target_os = "windows")))]
    let launched: std::io::Result<()> = Err(std::io::Error::other("no file manager known for this system"));
    launched.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editors_round_trip_through_their_ids() {
        for editor in Editor::ALL {
            assert_eq!(from_id(id_of(editor)), Some(editor));
        }
        assert_eq!(from_id("emacs"), None);
    }
}
