#![cfg_attr(all(not(debug_assertions), target_os = "windows"), windows_subsystem = "windows")]

use std::cell::RefCell;
use std::rc::Rc;

use gpui::{App, prelude::*};

use m4code::{app, datadir, harness, mcp, platform, store, terminal};
use m4code::app::{HideApp, HideOthers, Quit, ShowAllApps};
#[cfg(target_os = "macos")]
use m4code::app::{
    CloseSession, FocusSearch, ImportProject, NewSession, NextSession, OpenGithub, OpenSettings, PrevSession, SwapFocus, ToggleEditor, ToggleRight,
    ToggleShell, ToggleSidebar,
};
use m4code::shell::{Assets, MainWindow, init_ui, open_main_window};

/// The macOS menu bar. Every item is an existing m4code action, so menu, shortcut and sidebar share one code path;
/// shortcuts shown here come from the keymap bound in `init_ui`.
#[cfg(target_os = "macos")]
fn menu_bar() -> Vec<gpui::Menu> {
    use gpui::{Menu, MenuItem, OsAction, SystemMenuType};
    use gpui_kit::component::input;
    vec![
        Menu::new("m4code").items([
            MenuItem::action("Settings…", OpenSettings),
            MenuItem::separator(),
            MenuItem::os_submenu("Services", SystemMenuType::Services),
            MenuItem::separator(),
            MenuItem::action("Hide m4code", HideApp),
            MenuItem::action("Hide Others", HideOthers),
            MenuItem::action("Show All", ShowAllApps),
            MenuItem::separator(),
            MenuItem::action("Quit m4code", Quit),
        ]),
        Menu::new("File").items([
            MenuItem::action("New Session", NewSession),
            MenuItem::action("Show or Hide Shell", ToggleShell),
            MenuItem::action("Editor Mode", ToggleEditor),
            MenuItem::action("GitHub Issues & Pull Requests", OpenGithub),
            MenuItem::separator(),
            MenuItem::action("Add Project…", ImportProject),
            MenuItem::separator(),
            MenuItem::action("Close Session", CloseSession),
        ]),
        Menu::new("Edit").items([
            MenuItem::os_action("Cut", input::Cut, OsAction::Cut),
            MenuItem::os_action("Copy", input::Copy, OsAction::Copy),
            MenuItem::os_action("Paste", input::Paste, OsAction::Paste),
            MenuItem::separator(),
            MenuItem::os_action("Select All", input::SelectAll, OsAction::SelectAll),
        ]),
        Menu::new("View").items([
            MenuItem::action("Toggle Sidebar", ToggleSidebar),
            MenuItem::action("Toggle Right Sidebar", ToggleRight),
            MenuItem::action("Find Sessions", FocusSearch),
            MenuItem::separator(),
            MenuItem::action("Next Session", NextSession),
            MenuItem::action("Previous Session", PrevSession),
            MenuItem::separator(),
            MenuItem::action("Switch Focus Between Chat and Shell", SwapFocus),
        ]),
    ]
}

/// Write panics to `crash.log` next to the state file: release builds have no console to show them.
fn install_crash_log() {
    let path = store::Store::default_path().with_file_name("crash.log");
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let report = format!(
            "[{}] m4code {} panicked\n{info}\n{}\n\n",
            store::now(),
            env!("CARGO_PKG_VERSION"),
            std::backtrace::Backtrace::force_capture()
        );
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            use std::io::Write;
            let _ = f.write_all(report.as_bytes());
        }
        default_hook(info);
    }));
}

fn main() {
    // Hidden helper mode: m4code's built-in MCP server (see mcp/mod.rs).
    if std::env::args().nth(1).as_deref() == Some(mcp::FLAG) {
        std::process::exit(mcp::run());
    }
    // Hidden helper mode: runs one subagent task over ACP (see harness/runner.rs).
    if std::env::args().nth(1).as_deref() == Some(harness::runner::FLAG) {
        std::process::exit(harness::runner::run());
    }
    install_crash_log();
    #[cfg(windows)]
    m4code::priority::restore_own_priority();
    // Velopack install/update hooks must run before anything else. A no-op for dev builds.
    velopack::VelopackApp::build().run();

    // One app per data folder: a second one would race the first on state.json and the request files (#84). Debug
    // builds have their own folder, so a dev build still runs beside the installed app.
    let _data_folder = match datadir::lock(&datadir::data_dir(), std::time::Duration::from_secs(5)) {
        Ok(Some(lock)) => Some(lock),
        Ok(None) => {
            app::already_running::show();
            return;
        }
        // A folder that can't be locked (a read-only disk, say) is reported where it is first written, not here.
        Err(_) => None,
    };

    // TERM=xterm-256color / COLORTERM=truecolor for child processes.
    alacritty_terminal::tty::setup_env();
    terminal::prepare_child_env();

    // `m4code <folder>...` registers folders as projects (also what a shell "open with" would pass).
    let initial: Vec<std::path::PathBuf> = std::env::args().skip(1).map(std::path::PathBuf::from).filter(|p| p.is_dir()).collect();
    platform::read_login_path_in_background();

    gpui_kit::application().with_assets(Assets).run(move |cx: &mut App| {
        init_ui(cx);

        // The main window, once there is one. Cmd+Q / the Quit menu item go through the same confirmation as closing it.
        let main: Rc<RefCell<Option<MainWindow>>> = Rc::default();
        let quit_main = main.clone();
        cx.on_action(move |_: &Quit, cx| {
            let open = quit_main.borrow().clone();
            let quit = match open {
                Some((window, workspace)) => window.update(cx, |_, window, cx| workspace.update(cx, |ws, cx| ws.request_quit(window, cx))).unwrap_or(true),
                None => true,
            };
            if quit {
                cx.quit();
            }
        });
        cx.on_action(|_: &HideApp, cx| cx.hide());
        cx.on_action(|_: &HideOthers, cx| cx.hide_other_apps());
        cx.on_action(|_: &ShowAllApps, cx| cx.unhide_other_apps());
        #[cfg(target_os = "macos")]
        cx.set_menus(menu_bar());
        platform::prepare_notifications();

        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();

        // A first launch (no state file) starts with the setup window alone. Asked before anything loads the store.
        if store::Store::is_first_launch(&store::Store::default_path()) {
            let (setup_window, setup) = gpui_kit::open_window(app::setup_window_options(cx), cx, |window, cx| {
                cx.new(|cx| app::SetupView::new(app::SetupMode::FirstLaunch, None, window, cx))
            })
            .expect("open setup window");
            cx.subscribe(&setup, move |_, ev: &app::SetupEvent, cx| {
                let app::SetupEvent::Done { claude_path, enabled } = ev else { return };
                // The main window opens before the setup window closes: closing the last window quits the app.
                let (window, workspace) = open_main_window(initial.clone(), cx);
                workspace.update(cx, |ws, cx| ws.apply_setup(claude_path.clone(), enabled.clone(), cx));
                *main.borrow_mut() = Some((window, workspace));
                setup_window.update(cx, |_, window, _| window.remove_window()).ok();
            })
            .detach();
        } else {
            *main.borrow_mut() = Some(open_main_window(initial, cx));
        }
        cx.activate(true);
    });
}
