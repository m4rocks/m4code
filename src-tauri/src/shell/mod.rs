//! The desktop window around the host: one window, a tray, single instance, deep links and native dialogs.
//! Thin by design (issue §4): it starts the host in-process (or attaches to one that already owns the data folder,
//! lifetime rule 5) and hands the window a WebSocket URL. Everything the product does goes through that socket.

#[cfg(windows)]
use std::collections::VecDeque;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
#[cfg(windows)]
use std::time::Instant;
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

#[cfg(windows)]
const REBUILD_DELAY: Duration = Duration::from_millis(250);
#[cfg(windows)]
const RECOVERY_WINDOW: Duration = Duration::from_secs(60);
#[cfg(windows)]
const MAX_RECOVERIES: usize = 3;

/// Caps automatic WebView2 crash recoveries so a broken runtime cannot spin in a tight rebuild loop.
#[cfg(windows)]
#[derive(Default)]
struct RecoveryBudget {
    recent: VecDeque<Instant>,
}

#[cfg(windows)]
impl RecoveryBudget {
    fn allow(&mut self, now: Instant) -> bool {
        while self.recent.front().is_some_and(|t| now.saturating_duration_since(*t) >= RECOVERY_WINDOW) {
            self.recent.pop_front();
        }
        if self.recent.len() >= MAX_RECOVERIES {
            return false;
        }
        self.recent.push_back(now);
        true
    }
}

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
    /// Set while tearing down and recreating a dead main window so `ExitRequested` does not treat the gap as a quit.
    rebuilding: Mutex<bool>,
    /// The shortcut combos (`mod+shift+p`) the client registered for native interception; see
    /// `install_shortcut_monitor`. Empty until the page registers, and on every platform but macOS.
    shortcuts: Mutex<HashSet<String>>,
    #[cfg(windows)]
    recovery: Mutex<RecoveryBudget>,
}

#[tauri::command]
fn host_connection(state: tauri::State<'_, ShellState>) -> HostConnection {
    state.connection.clone()
}

#[tauri::command]
fn register_shortcuts(state: tauri::State<'_, ShellState>, combos: Vec<String>) {
    *state.shortcuts.lock().unwrap() = combos.into_iter().collect();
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
/// An invisible window loads the client all the same, exactly as one hidden behind the tray does.
fn build_main_window(app: &AppHandle, visible: bool) -> tauri::Result<()> {
    let config = app.config().app.windows.iter().find(|w| w.label == "main").expect("a main window in the config");
    let builder = tauri::WebviewWindowBuilder::from_config(app, config)?.visible(visible);
    #[cfg(target_os = "macos")]
    let builder = builder
        .decorations(true)
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(16.0, 20.0));
    #[cfg(windows)]
    watch_webview_process(app, &builder.build()?);
    #[cfg(not(windows))]
    builder.build()?;
    Ok(())
}

/// WebView2's browser or renderer process can exit underneath the native window (e.g., runtime update, GPU crash, or
/// external termination), leaving a permanently blank HWND. Reload on renderer exit and rebuild the window on browser
/// process exit so the in-process host and running sessions keep going uninterrupted.
#[cfg(windows)]
fn watch_webview_process(app: &AppHandle, window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    };
    use webview2_com::ProcessFailedEventHandler;

    let app = app.clone();
    if let Err(why) = window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else {
            return;
        };
        let handler = ProcessFailedEventHandler::create(Box::new(move |sender, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            args.ProcessFailedKind(&mut kind)?;
            if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
                tracing::warn!("WebView2 browser process exited; rebuilding main window");
                rebuild_main_window(&app);
            } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                let allowed = app.state::<ShellState>().recovery.lock().unwrap().allow(Instant::now());
                if allowed {
                    tracing::warn!("WebView2 render process exited; reloading");
                    if let Some(webview) = sender {
                        let _ = webview.Reload();
                    }
                } else {
                    tracing::error!("WebView2 render process exited repeatedly; skipping reload");
                }
            } else {
                tracing::warn!(kind = kind.0, "WebView2 process failed");
            }
            Ok(())
        }));
        let mut token = 0i64;
        if let Err(why) = core.add_ProcessFailed(&handler, &mut token) {
            tracing::warn!("could not attach WebView2 ProcessFailed handler: {why}");
        }
    }) {
        tracing::warn!("could not access WebView2 controller: {why}");
    }
}

/// Tears down a dead main window off the COM callback and recreates it after a short pause so Tauri unregisters the
/// `"main"` label and WebView2 releases its user-data lock.
#[cfg(windows)]
fn rebuild_main_window(app: &AppHandle) {
    let state = app.state::<ShellState>();
    if *state.quitting.lock().unwrap() {
        return;
    }
    {
        let mut rebuilding = state.rebuilding.lock().unwrap();
        if *rebuilding {
            return;
        }
        if !state.recovery.lock().unwrap().allow(Instant::now()) {
            tracing::error!("WebView2 browser process exited repeatedly; not rebuilding main window");
            return;
        }
        *rebuilding = true;
    }

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let destroy_app = app.clone();
        if app
            .run_on_main_thread(move || {
                let was_visible = destroy_app
                    .get_webview_window("main")
                    .map(|window| {
                        let visible = window.is_visible().unwrap_or(true);
                        let _ = window.destroy();
                        visible
                    })
                    .unwrap_or(true);
                let _ = done_tx.send(was_visible);
            })
            .is_err()
        {
            *app.state::<ShellState>().rebuilding.lock().unwrap() = false;
            return;
        }

        let was_visible = done_rx.await.unwrap_or(true);
        tokio::time::sleep(REBUILD_DELAY).await;

        let create_app = app.clone();
        if app
            .run_on_main_thread(move || {
                let state = create_app.state::<ShellState>();
                if !*state.quitting.lock().unwrap() {
                    match build_main_window(&create_app, true) {
                        Ok(()) => {
                            if !was_visible
                                && let Some(window) = create_app.get_webview_window("main")
                            {
                                let _ = window.hide();
                            }
                        }
                        Err(why) => tracing::error!("failed to rebuild main window after WebView2 exit: {why}"),
                    }
                }
                *state.rebuilding.lock().unwrap() = false;
            })
            .is_err()
        {
            *app.state::<ShellState>().rebuilding.lock().unwrap() = false;
        }
    });
}

/// A shortcut the monitor intercepted, as the key it was: the client replays it as a `keydown`.
#[cfg(target_os = "macos")]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeShortcut {
    key: String,
    code: String,
    meta_key: bool,
    shift_key: bool,
    alt_key: bool,
}

/// The combo name the client spells here (`mod+shift+p`), in its canonical order.
#[cfg(target_os = "macos")]
fn shortcut_combo(key: &str, shift: bool, alt: bool) -> String {
    format!(
        "mod+{}{}{}",
        if shift { "shift+" } else { "" },
        if alt { "alt+" } else { "" },
        key
    )
}

/// The key and `event.code` for a typed character, lowercased: letters and digits by range, then the
/// punctuation a combo can name. Shift rewrites the character for digits and punctuation, so a shifted
/// symbol combo does not match here and falls through to the page.
#[cfg(target_os = "macos")]
fn typed_key(chars: &str) -> Option<(String, String)> {
    let mut chars = chars.chars();
    let ch = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    let code = match ch {
        'a'..='z' => format!("Key{}", ch.to_ascii_uppercase()),
        '0'..='9' => format!("Digit{ch}"),
        ',' => "Comma".to_string(),
        '.' => "Period".to_string(),
        '/' => "Slash".to_string(),
        '\\' => "Backslash".to_string(),
        ';' => "Semicolon".to_string(),
        '\'' => "Quote".to_string(),
        '[' => "BracketLeft".to_string(),
        ']' => "BracketRight".to_string(),
        '-' => "Minus".to_string(),
        '=' => "Equal".to_string(),
        '`' => "Backquote".to_string(),
        _ => return None,
    };
    Some((ch.to_string(), code))
}

/// The combo key and `event.code` for a named key, by its key code: the keys whose typed character Shift
/// alone would rewrite or that type no character at all.
#[cfg(target_os = "macos")]
fn special_key(key_code: u16) -> Option<(&'static str, &'static str)> {
    Some(match key_code {
        126 => ("arrowup", "ArrowUp"),
        125 => ("arrowdown", "ArrowDown"),
        124 => ("arrowright", "ArrowRight"),
        123 => ("arrowleft", "ArrowLeft"),
        53 => ("escape", "Escape"),
        36 | 76 => ("enter", "Enter"),
        48 => ("tab", "Tab"),
        49 => (" ", "Space"),
        51 => ("backspace", "Backspace"),
        117 => ("delete", "Delete"),
        115 => ("home", "Home"),
        119 => ("end", "End"),
        116 => ("pageup", "PageUp"),
        121 => ("pagedown", "PageDown"),
        122 => ("f1", "F1"),
        120 => ("f2", "F2"),
        99 => ("f3", "F3"),
        118 => ("f4", "F4"),
        96 => ("f5", "F5"),
        97 => ("f6", "F6"),
        98 => ("f7", "F7"),
        100 => ("f8", "F8"),
        101 => ("f9", "F9"),
        109 => ("f10", "F10"),
        103 => ("f11", "F11"),
        111 => ("f12", "F12"),
        _ => return None,
    })
}

/// WKWebView consumes some Command chords as Cocoa text key equivalents whenever an editable surface has
/// focus (Cmd+J is justify; the composer and the terminal both lose it that way), so no keydown reaches
/// the page for them. A local event monitor runs before dispatch: for each combo the client registered
/// through `register_shortcuts` it swallows the press and emits `m4code-shortcut`, which the client's
/// binding listener replays as the keydown it already understands. Chords the client did not register —
/// every `when`-gated one, and the system's own copy/paste/undo — pass through untouched, as does any
/// chord planted while the main window is not the focused one (a native modal dialog has the keyboard
/// then). The monitor lives for the app's life and is never removed.
#[cfg(target_os = "macos")]
fn install_shortcut_monitor(app: &AppHandle) {
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags};

    let handle = app.clone();
    let handler = block2::RcBlock::new(move |event: std::ptr::NonNull<NSEvent>| {
        // The monitor block owns the event for the call.
        let event = unsafe { event.as_ref() };
        let flags = event.modifierFlags();
        // Control+Command is never an app chord (the client's matcher requires no Control on macOS):
        // leave those presses, and everything without Command, exactly as they were.
        if !flags.contains(NSEventModifierFlags::Command) || flags.contains(NSEventModifierFlags::Control) {
            return std::ptr::from_ref(event).cast_mut();
        }
        let shift = flags.contains(NSEventModifierFlags::Shift);
        let alt = flags.contains(NSEventModifierFlags::Option);
        let (key, code) = match special_key(event.keyCode()) {
            Some((key, code)) => (key.to_string(), code.to_string()),
            None => match event
                .charactersIgnoringModifiers()
                .as_ref()
                .map(|chars| chars.to_string().to_lowercase())
                .and_then(|chars| typed_key(&chars))
            {
                Some(pair) => pair,
                None => return std::ptr::from_ref(event).cast_mut(),
            },
        };
        if !handle.state::<ShellState>().shortcuts.lock().unwrap().contains(&shortcut_combo(&key, shift, alt)) {
            return std::ptr::from_ref(event).cast_mut();
        }
        // Only the focused main window's chords are the app's to take: with a native modal dialog up, or
        // the window hidden behind the tray, the press belongs to whoever has the keyboard.
        if let Some(window) = handle.get_webview_window("main")
            && window.is_focused().unwrap_or(false)
        {
            if !event.isARepeat() {
                let _ = handle.emit(
                    "m4code-shortcut",
                    NativeShortcut { key, code, meta_key: true, shift_key: shift, alt_key: alt },
                );
            }
            return std::ptr::null_mut();
        }
        std::ptr::from_ref(event).cast_mut()
    });
    let monitor = unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &handler)
    };
    std::mem::forget(monitor);
}

fn show_window(app: &AppHandle) {
    if app.get_webview_window("main").is_none() && !*app.state::<ShellState>().rebuilding.lock().unwrap() {
        let _ = build_main_window(app, true);
    }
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

/// The local background setting decides whether closing the window ends sessions.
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
    let icon = app.default_window_icon().cloned().expect("bundle icon");
    // Extract the white lettering from the dark tile. macOS tints its alpha mask to match the menu bar.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let icon = {
        let mut pixels = icon.rgba().to_vec();
        for pixel in pixels.as_chunks_mut::<4>().0 {
            let ink = pixel[0].saturating_sub(18) as u16;
            pixel[3] = (ink * pixel[3] as u16 / 237) as u8;
            pixel[..3].fill(255);
        }
        tauri::image::Image::new_owned(pixels, icon.width(), icon.height())
    };
    let tray = TrayIconBuilder::with_id("main")
        .icon_templated(icon)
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
        let mut visible = host.settings().close_to_tray;
        if !visible {
            tray.set_visible(false)?;
        }
        tauri::async_runtime::spawn(async move {
            loop {
                match events.recv().await {
                    Ok(published) if matches!(published.event, Event::Thread { .. } | Event::ThreadRemoved { .. }) => {
                        let _ = tray.set_tooltip(Some(tray_tooltip(Some(&host))));
                    }
                    Ok(published) if !matches!(published.event, Event::Settings { .. }) => continue,
                    Ok(_) | Err(RecvError::Lagged(_)) => {
                        let next = host.settings().close_to_tray;
                        if visible != next && tray.set_visible(next).is_ok() {
                            visible = next;
                        }
                    }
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
    let options = match host::Options::from_args(args) {
        Ok(options) => options,
        Err(why) => {
            eprintln!("m4code: {why}");
            std::process::exit(2);
        }
    };
    // Started at sign-in: the window waits hidden behind the tray until the user opens it.
    let hidden = args.iter().any(|a| a == crate::autostart::HIDDEN_FLAG);
    host::use_data_dir(&options.data);
    crate::logging::init(&options.data, "app");
    crate::platform::prepare_child_env();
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
            if argv.iter().any(|a| a == crate::autostart::HIDDEN_FLAG) {
                return;
            }
            show_window(app);
            if let Some(url) = argv.iter().find(|a| a.starts_with("m4code://") || a.starts_with("m4code-dev://")) {
                let _ = app.emit("deep-link", url.clone());
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        // Decorations are a platform choice (overlay title bar on macOS, frameless elsewhere), not user state:
        // restoring an older state file's `decorated: false` would strip macOS's traffic light buttons. A hidden start
        // must not restore the last run's visibility either.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::all() - StateFlags::DECORATIONS - if hidden { StateFlags::VISIBLE } else { StateFlags::empty() })
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(update::Pending::default())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(ShellState {
            connection,
            host: host.clone(),
            quitting: Mutex::new(false),
            rebuilding: Mutex::new(false),
            shortcuts: Mutex::new(HashSet::new()),
            #[cfg(windows)]
            recovery: Mutex::new(RecoveryBudget::default()),
        })
        .invoke_handler(tauri::generate_handler![update::check_update, update::install_update, host_connection, register_shortcuts, notify, pick_folder, open_external])
        .setup(move |app| {
            let handle = app.handle().clone();
            // Without a tray icon to open it from, a hidden window could only be reached by launching m4code again.
            let tray = tray_visible() && host.as_ref().is_none_or(|host| host.settings().close_to_tray);
            build_main_window(&handle, !hidden || !tray)?;
            #[cfg(target_os = "macos")]
            install_shortcut_monitor(&handle);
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
            let state = app.state::<ShellState>();
            if *state.rebuilding.lock().unwrap() {
                api.prevent_exit();
                return;
            }
            let quitting = *state.quitting.lock().unwrap();
            if code.is_none() && !quitting && state.host.is_some() {
                api.prevent_exit();
                quit(app);
            }
        }
    });
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn recovery_budget_caps_burst_and_resets_after_window() {
        let mut budget = RecoveryBudget::default();
        let t0 = Instant::now();
        assert!(budget.allow(t0));
        assert!(budget.allow(t0 + Duration::from_secs(5)));
        assert!(budget.allow(t0 + Duration::from_secs(10)));
        assert!(!budget.allow(t0 + Duration::from_secs(15)));
        assert!(budget.allow(t0 + RECOVERY_WINDOW));
    }
}

#[cfg(all(test, target_os = "macos"))]
mod shortcut_tests {
    use super::*;

    #[test]
    fn combos_are_spelled_the_way_the_client_registers_them() {
        assert_eq!(shortcut_combo("j", false, false), "mod+j");
        assert_eq!(shortcut_combo("p", true, false), "mod+shift+p");
        assert_eq!(shortcut_combo("b", false, true), "mod+alt+b");
        assert_eq!(shortcut_combo("arrowdown", false, true), "mod+alt+arrowdown");
        assert_eq!(shortcut_combo(",", false, false), "mod+,");
    }

    #[test]
    fn typed_keys_name_their_code() {
        assert_eq!(typed_key("j"), Some(("j".to_string(), "KeyJ".to_string())));
        assert_eq!(typed_key("1"), Some(("1".to_string(), "Digit1".to_string())));
        assert_eq!(typed_key(","), Some((",".to_string(), "Comma".to_string())));
        assert_eq!(typed_key("!"), None);
        assert_eq!(typed_key("jj"), None);
    }

    #[test]
    fn special_keys_are_named_by_key_code() {
        assert_eq!(special_key(125), Some(("arrowdown", "ArrowDown")));
        assert_eq!(special_key(36), Some(("enter", "Enter")));
        assert_eq!(special_key(0), None);
        // HIToolbox kVK_F8..F12 (0x64, 0x65, 0x6D, 0x67, 0x6F), in F8..F12 order.
        assert_eq!(special_key(100), Some(("f8", "F8")));
        assert_eq!(special_key(101), Some(("f9", "F9")));
        assert_eq!(special_key(109), Some(("f10", "F10")));
        assert_eq!(special_key(103), Some(("f11", "F11")));
        assert_eq!(special_key(111), Some(("f12", "F12")));
        assert_eq!(special_key(107), None);
    }
}
