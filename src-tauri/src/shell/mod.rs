//! The desktop window around the host: one window, a tray, single instance, deep links and native dialogs.
//! Thin by design (issue §4): it starts the host in-process (or attaches to one that already owns the data folder,
//! lifetime rule 5) and hands the window a WebSocket URL. Everything the product does goes through that socket.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::StateFlags;
use tokio::sync::broadcast::error::RecvError;

use crate::host::{self, Host, Launch};
use crate::protocol::{Event, ThreadStatus};

mod update;

/// How long quitting waits for the sessions to save what they were doing before the process ends anyway.
const STOP_WAIT: Duration = Duration::from_secs(3);

#[derive(Clone, Serialize)]
struct HostConnection {
    url: String,
    token: Option<String>,
}

struct ShellState {
    connection: HostConnection,
    /// The in-process host; `None` when this window attached to another process's host.
    host: Option<Arc<Host>>,
    /// Set once the user agreed to quit, so the exit path does not ask twice.
    quitting: Mutex<bool>,
}

#[tauri::command]
fn host_connection(state: tauri::State<'_, ShellState>) -> HostConnection {
    state.connection.clone()
}

#[tauri::command]
fn notify(app: AppHandle, title: String, body: String) -> Result<(), String> {
    app.notification().builder().title(title).body(body).show().map_err(|e| e.to_string())
}

#[tauri::command]
async fn pick_folder(app: AppHandle) -> Option<String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |folder| {
        let _ = send.send(folder.and_then(|f| f.into_path().ok()).map(|p| p.to_string_lossy().into_owned()));
    });
    receive.await.ok().flatten()
}

#[tauri::command]
fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    // Only web and mail links leave the app; a file:// or custom scheme from agent output must not launch programs.
    if !(url.starts_with("https://") || url.starts_with("http://") || url.starts_with("mailto:")) {
        return Err(format!("Refusing to open {url}"));
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// Stock GNOME hides tray icons, so closing the window there must ask instead of silently hiding (lifetime rule 2).
fn tray_visible() -> bool {
    !cfg!(target_os = "linux") || std::env::var("XDG_CURRENT_DESKTOP").map_or(true, |desktop| desktop != "GNOME")
}

/// The link handler's entry carries the app's name, so a dock that matches the window by name can pick it over the
/// real launcher, and the template has no icon. Install the icons into the user's hicolor theme and name one in the
/// entry, so whichever entry the dock picks shows m4code's icon.
#[cfg(target_os = "linux")]
fn give_link_handler_an_icon(share: &std::path::Path) {
    const ICONS: [(&str, &[u8]); 3] = [
        ("32x32", include_bytes!("../../icons/32x32.png")),
        ("128x128", include_bytes!("../../icons/128x128.png")),
        ("256x256", include_bytes!("../../icons/128x128@2x.png")),
    ];
    let mut icon = None;
    for (size, bytes) in ICONS {
        let path = share.join("icons/hicolor").join(size).join("apps/m4code.png");
        let current = std::fs::read(&path).ok().as_deref() == Some(bytes);
        if current || (std::fs::create_dir_all(path.parent().unwrap()).is_ok() && std::fs::write(&path, bytes).is_ok()) {
            icon = Some(path);
        }
    }
    let Some(icon) = icon else { return };
    let entry = share.join("applications/m4code-handler.desktop");
    let Ok(text) = std::fs::read_to_string(&entry) else { return };
    if text.lines().any(|line| line.starts_with("Icon=")) {
        return;
    }
    let with_icon = text.replacen("[Desktop Entry]\n", &format!("[Desktop Entry]\nIcon={}\n", icon.display()), 1);
    if with_icon != text {
        let _ = std::fs::write(&entry, with_icon);
    }
}

/// Builds the window from its config entry, which has `create: false`. Elsewhere the app draws its own window buttons;
/// macOS keeps its traffic lights over the content, centred on the 40px top bar: tao keeps each button where it sat in
/// AppKit's own title bar, about 7px above its foot, and makes that bar the button's height plus `y` tall. `hiddenTitle` only exists on the
/// builder, and the per-platform config files cannot carry it because `--config` replaces the whole window list.
fn build_main_window(app: &AppHandle) -> tauri::Result<()> {
    let config = app.config().app.windows.iter().find(|w| w.label == "main").expect("a main window in the config");
    let builder = tauri::WebviewWindowBuilder::from_config(app, config)?;
    #[cfg(target_os = "macos")]
    let builder = builder
        .decorations(true)
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(16.0, 20.0));
    builder.build()?;
    Ok(())
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn working_titles(host: &Host) -> Vec<String> {
    host.db.threads().into_iter().filter(|t| t.status == ThreadStatus::Working).map(|t| t.title).collect()
}

fn running_sessions(app: &AppHandle) -> Vec<String> {
    app.state::<ShellState>().host.as_deref().map(working_titles).unwrap_or_default()
}

/// Marks the app as quitting and stops every session, waiting a moment for each to save its turn.
async fn stop_sessions(app: &AppHandle) {
    let host = {
        let state = app.state::<ShellState>();
        *state.quitting.lock().unwrap() = true;
        state.host.clone()
    };
    if let Some(host) = host {
        // Stopping a session ends its turn and writes the row; the process waits for that rather than killing a
        // transcript mid-write, but not forever.
        host.stop_all_and_wait(STOP_WAIT).await;
    }
}

/// Quit, asking first when it would stop running turns and naming them (lifetime rule 3).
fn quit(app: &AppHandle) {
    let working = running_sessions(app);
    if working.is_empty() {
        exit(app);
        return;
    }
    show_window(app);
    let list = working.iter().map(|t| format!("• {t}")).collect::<Vec<_>>().join("\n");
    let handle = app.clone();
    app.dialog()
        .message(format!("Quitting stops these running sessions:\n\n{list}"))
        .title("Stop running sessions?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Quit and stop them".into(), "Keep running".into()))
        .show(move |confirmed| {
            if confirmed {
                exit(&handle);
            }
        });
}

fn exit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        stop_sessions(&app).await;
        app.exit(0);
    });
}

/// Closing the window keeps the host alive (lifetime rules 1 and 2); only Quit ends sessions.
fn on_close(app: &AppHandle) {
    let window = app.get_webview_window("main");
    let attached = app.state::<ShellState>().host.is_none();
    if attached {
        // Another process owns the sessions; this window holds nothing worth keeping.
        app.exit(0);
        return;
    }
    let close_to_tray = app.state::<ShellState>().host.as_ref().is_none_or(|host| host.settings().close_to_tray);
    if !close_to_tray {
        quit(app);
        return;
    }
    if tray_visible() {
        if let Some(window) = window {
            let _ = window.hide();
        }
        return;
    }
    let handle = app.clone();
    app.dialog()
        .message("Keep m4code running in the background so sessions continue? Open m4code again to bring the window back.")
        .title("Close m4code")
        .buttons(MessageDialogButtons::OkCancelCustom("Keep running".into(), "Quit".into()))
        .show(move |keep| {
            if keep {
                if let Some(window) = handle.get_webview_window("main") {
                    let _ = window.hide();
                }
            } else {
                quit(&handle);
            }
        });
}

fn tray_tooltip(host: Option<&Host>) -> String {
    match host {
        Some(host) => match working_titles(host).len() {
            0 => "m4code".into(),
            1 => "m4code: 1 session running".into(),
            n => format!("m4code: {n} sessions running"),
        },
        None => "m4code".into(),
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show m4code", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit_item])?;
    let host = app.state::<ShellState>().host.clone();
    let tray = TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().cloned().expect("bundle icon"))
        .tooltip(tray_tooltip(host.as_deref()))
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_window(app),
            "quit" => quit(app),
            _ => {}
        })
        .build(app)?;
    // The tooltip follows thread events, so it never polls. A burst that outran this listener is skipped: letting it
    // end the loop would freeze the tooltip for the rest of the run.
    if let Some(host) = host {
        let mut events = host.subscribe();
        tauri::async_runtime::spawn(async move {
            loop {
                match events.recv().await {
                    Ok(published) if matches!(published.event, Event::Thread { .. } | Event::ThreadRemoved { .. }) => {
                        let _ = tray.set_tooltip(Some(tray_tooltip(Some(&host))));
                    }
                    Ok(_) => {}
                    Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => break,
                }
            }
        });
    }
    Ok(())
}

/// Desktop notifications for host `notify` events, shown only when the window is not focused.
fn forward_notifications(app: &AppHandle, host: Arc<Host>) {
    let app = app.clone();
    let mut events = host.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            let published = match events.recv().await {
                Ok(published) => published,
                // As with the tray: a burst of events must not end notifications for the rest of the run.
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => break,
            };
            if let Event::Notify { title, body, .. } = published.event {
                let focused = app.get_webview_window("main").and_then(|w| w.is_focused().ok()).unwrap_or(false);
                if !focused {
                    let _ = app.notification().builder().title(title).body(body).show();
                }
            }
        }
    });
}

pub fn run(args: &[String]) {
    let data = host::Options::from_args(args).map(|o| o.data).unwrap_or_else(|_| crate::datadir::data_dir());
    host::use_data_dir(&data);
    crate::logging::init(&data, "app");
    alacritty_terminal::tty::setup_env();
    crate::terminal::prepare_child_env();

    let options = match host::Options::from_args(args) {
        Ok(options) => options,
        Err(why) => {
            eprintln!("m4code: {why}");
            std::process::exit(2);
        }
    };
    let launch = tauri::async_runtime::block_on(host::start(options));
    let (connection, host, started) = match launch {
        Ok(Launch::Started(started)) => {
            let connection = HostConnection {
                url: format!("ws://{}/ws", started.addr),
                token: Some(started.host.auth.bootstrap().to_string()),
            };
            (connection, Some(started.host.clone()), Some(started))
        }
        Ok(Launch::Attach { url, token }) => (HostConnection { url, token: Some(token) }, None, None),
        Err(why) => {
            tracing::error!("host did not start: {why}");
            eprintln!("m4code: {why}");
            std::process::exit(1);
        }
    };

    let app = tauri::Builder::default()
        // Must come first: a second launch hands its arguments here and exits (it reattaches to this window).
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            show_window(app);
            if let Some(url) = argv.iter().find(|a| a.starts_with("m4code://") || a.starts_with("m4code-dev://")) {
                let _ = app.emit("deep-link", url.clone());
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        // Decorations are a platform choice (overlay title bar on macOS, frameless elsewhere), not user state:
        // restoring an older state file's `decorated: false` would strip macOS's traffic light buttons.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::all() - StateFlags::DECORATIONS)
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(ShellState { connection, host: host.clone(), quitting: Mutex::new(false) })
        .invoke_handler(tauri::generate_handler![host_connection, notify, pick_folder, open_external])
        .setup(move |app| {
            let handle = app.handle().clone();
            build_main_window(&handle)?;
            #[cfg(windows)]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let _ = app.deep_link().register_all();
            }
            // On Linux the plugin writes `<binary>-handler.desktop`, and the dev binary has the same name as the
            // installed one, so only an AppImage registers: a distro package's own entry already claims the scheme,
            // and a dev build would point the installed app's links at itself.
            #[cfg(target_os = "linux")]
            if app.env().appimage.is_some() {
                use tauri_plugin_deep_link::DeepLinkExt;
                let _ = app.deep_link().register_all();
                if let Ok(share) = app.path().data_dir() {
                    give_link_handler_an_icon(&share);
                }
            }
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let links = handle.clone();
                app.deep_link().on_open_url(move |event| {
                    show_window(&links);
                    for url in event.urls() {
                        let _ = links.emit("deep-link", url.to_string());
                    }
                });
            }
            if tray_visible() {
                build_tray(&handle)?;
            }
            if let Some(host) = host.clone() {
                forward_notifications(&handle, host);
                // Only the window that owns the host updates: an attached one would restart under the owner.
                update::start(&handle);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                if !*app.state::<ShellState>().quitting.lock().unwrap() {
                    api.prevent_close();
                    on_close(app);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("the window could not start");

    // Keep the host's server and data-folder lock alive for the whole run.
    let _started = started;
    app.run(|app, event| {
        // An exit the app did not ask for (Cmd+Q on macOS, the system's own quit) goes through Quit, which asks
        // before stopping running sessions (lifetime rule 3). The window only ever hides, so this is never "the last
        // window closed".
        if let RunEvent::ExitRequested { api, code, .. } = event {
            let quitting = *app.state::<ShellState>().quitting.lock().unwrap();
            if code.is_none() && !quitting && app.state::<ShellState>().host.is_some() {
                api.prevent_exit();
                quit(app);
            }
        }
    });
}
