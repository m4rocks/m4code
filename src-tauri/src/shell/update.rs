//! Keep the signed download in the owning desktop until the user chooses to restart.
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

#[derive(Default)]
pub struct Pending(Mutex<Option<(Update, Vec<u8>)>>);

#[tauri::command]
pub async fn check_update(app: AppHandle, pending: State<'_, Pending>) -> Result<Option<String>, String> {
    if cfg!(debug_assertions) || app.state::<super::ShellState>().host.is_none() {
        return Err("Check from the installed desktop that hosts this device.".into());
    }
    let mut slot = pending.0.lock().await;
    if let Some((update, _)) = slot.as_ref() {
        return Ok(Some(update.version.clone()));
    }
    let updater = app.updater_builder().timeout(std::time::Duration::from_secs(180)).build().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let bytes = update.download(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    let version = update.version.clone();
    *slot = Some((update, bytes));
    Ok(Some(version))
}

#[tauri::command]
pub async fn install_update(app: AppHandle, pending: State<'_, Pending>) -> Result<(), String> {
    let mut slot = pending.0.lock().await;
    let Some((update, bytes)) = slot.as_ref() else {
        return Err("Check for updates again.".into());
    };
    let working = super::running_sessions(&app);
    if !working.is_empty() {
        return Err(format!("Wait for these sessions to finish before restarting: {}", working.join(", ")));
    }
    super::stop_sessions(&app).await;
    if let Err(error) = update.install(bytes) {
        *app.state::<super::ShellState>().quitting.lock().unwrap() = false;
        return Err(error.to_string());
    }
    *slot = None;
    app.restart();
}
