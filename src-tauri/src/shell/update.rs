//! Updates from the GitHub release feed. A release build checks shortly after launch and then every few hours,
//! downloads a newer version in the background, and asks before installing it, because installing restarts the app
//! and so stops running sessions. Dev builds never check.

use std::time::Duration;

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};

const FIRST_CHECK: Duration = Duration::from_secs(15);
const RECHECK: Duration = Duration::from_secs(6 * 60 * 60);

pub fn start(app: &AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK).await;
        loop {
            // Once a downloaded update has been offered, stop checking: the next launch offers it again.
            if check(&app).await {
                break;
            }
            tokio::time::sleep(RECHECK).await;
        }
    });
}

/// True when an update was downloaded and offered.
async fn check(app: &AppHandle) -> bool {
    if app.state::<super::ShellState>().host.as_ref().is_some_and(|host| !host.settings().auto_update) {
        return false;
    }
    let update = match app.updater().map_err(|e| e.to_string()) {
        Ok(updater) => match updater.check().await {
            Ok(Some(update)) => update,
            Ok(None) => return false,
            Err(why) => {
                tracing::warn!("update check failed: {why}");
                return false;
            }
        },
        Err(why) => {
            tracing::warn!("updater unavailable: {why}");
            return false;
        }
    };
    let bytes = match update.download(|_, _| {}, || {}).await {
        Ok(bytes) => bytes,
        Err(why) => {
            tracing::warn!("update {} did not download: {why}", update.version);
            return false;
        }
    };
    tracing::info!("update {} downloaded", update.version);
    offer(app, update, bytes);
    true
}

fn offer(app: &AppHandle, update: Update, bytes: Vec<u8>) {
    let working = super::running_sessions(app);
    let mut message = format!("m4code {} is ready to install. m4code restarts to finish.", update.version);
    if !working.is_empty() {
        let list = working.iter().map(|t| format!("• {t}")).collect::<Vec<_>>().join("\n");
        message.push_str(&format!("\n\nRestarting stops these running sessions:\n\n{list}"));
    }
    let handle = app.clone();
    app.dialog()
        .message(message)
        .title("Update m4code")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom("Restart and update".into(), "Later".into()))
        .show(move |confirmed| {
            if confirmed {
                tauri::async_runtime::spawn(async move { install(handle, update, bytes).await });
            }
        });
}

async fn install(app: AppHandle, update: Update, bytes: Vec<u8>) {
    super::stop_sessions(&app).await;
    if let Err(why) = update.install(bytes) {
        tracing::error!("update {} did not install: {why}", update.version);
        app.dialog()
            .message(format!("m4code {} could not be installed: {why}", update.version))
            .title("Update failed")
            .kind(MessageDialogKind::Error)
            .show(|_| {});
        return;
    }
    // On Windows the installer has already closed the app; elsewhere start the new version.
    app.restart();
}
