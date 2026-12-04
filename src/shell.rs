//! Shared window startup, icon/logo assets, and UI initialization used by both the desktop binary and the wasm web app.

use gpui::{AnyWindowHandle, App, Bounds, Entity, KeyBinding, TitlebarOptions, WindowBounds, WindowOptions, prelude::*, px, size};
use gpui_kit::component::TitleBar;

use crate::{app, panels, platform};
use crate::app::Workspace;

// The Lucide icons the app draws (`IconName::` anywhere in `src`) and the title bar's window controls. The test
// in `lib.rs` fails when one is used but not listed here, which would otherwise show as a blank spot.
gpui_kit::assets::icon_assets!(
    AppIcons,
    [
        WindowMinimize, WindowMaximize, WindowRestore, WindowClose, Archive, ArchiveRestore, ArrowDown, ArrowDownToLine, ArrowLeft, ArrowUp, Brackets, Brain, Check, ChevronDown, ChevronRight, ChevronUp,
        Circle, CircleAlert, CircleCheck, CircleDot, CircleDotDashed, CircleQuestionMark, CircleSlash, CircleSmall, CircleX, Clipboard, Clock, Copy, CornerDownRight, Ellipsis, Eye, ExternalLink, File, FileDiff, FileText, Folder, FolderGit2, FolderOpen, GitBranch, Link, GitCommitHorizontal, GitMerge, GitPullRequest,
        GitPullRequestClosed, GitPullRequestDraft, HeartPlus, Info, Keyboard, ListChecks, ListPlus, LoaderCircle, Lock, LockOpen, ShieldCheck, MessageSquare, FileCode, PanelBottom, PanelLeft, PanelRight, Paperclip, Pencil, Play, Plus, RefreshCw, Search, SearchX,
        Send, Settings, Square, Terminal, TriangleAlert, Undo2, Wrench, X
    ]
);

/// The icons above and the providers' logos (`panels::logos`).
pub struct Assets;

impl gpui::AssetSource for Assets {
    fn load(&self, path: &str) -> gpui::Result<Option<std::borrow::Cow<'static, [u8]>>> {
        match panels::logos::load(path) {
            Some(svg) => Ok(Some(std::borrow::Cow::Borrowed(svg))),
            None => AppIcons.load(path),
        }
    }

    fn list(&self, path: &str) -> gpui::Result<Vec<gpui::SharedString>> {
        let mut found = AppIcons.list(path)?;
        found.extend(panels::logos::ALL.iter().map(|l| l.path).filter(|p| p.starts_with(path)).map(Into::into));
        Ok(found)
    }
}

pub type MainWindow = (AnyWindowHandle, Entity<Workspace>);

pub fn init_ui(cx: &mut App) {
    gpui_kit::init(cx);
    app::register_languages();
    crate::panels::theme::install(cx);
    cx.bind_keys(app::keymap::bindings());
    // The text-input library binds these globally. A focused terminal must receive them as plain keys.
    cx.bind_keys(
        ["tab", "shift-tab", "ctrl-a", "ctrl-c", "ctrl-x", "ctrl-y", "ctrl-z", "ctrl-v"]
            .map(|k| KeyBinding::new(k, gpui::NoAction, Some("Terminal"))),
    );
}

/// Open the main window with its workspace; closing it asks first when sessions are still working.
pub fn open_main_window(initial: Vec<std::path::PathBuf>, cx: &mut App) -> MainWindow {
    let bounds = app::saved_window_bounds(cx).unwrap_or_else(|| WindowBounds::Windowed(Bounds::centered(None, size(px(1280.0), px(800.0)), cx)));
    // AppKit's standard window buttons are 14 px tall; center them in the top bar so the
    // traffic lights line up with its controls (and get equal space above and below).
    let traffic_light_y = (panels::theme::TOPBAR_HEIGHT - 14.0) / 2.0;
    // Opened through gpui_kit so the window gets the component library's Root (text inputs need it).
    let (window, workspace) = gpui_kit::open_window(
        WindowOptions {
            window_bounds: Some(bounds),
            window_min_size: Some(size(px(360.0), px(420.0))),
            titlebar: Some(TitlebarOptions {
                title: Some("m4code".into()),
                traffic_light_position: Some(gpui::point(px(14.0), px(traffic_light_y))),
                ..TitleBar::title_bar_options()
            }),
            // The top bar owns dragging and double-click (see TitleBar::window_options).
            app_owns_titlebar_drag: true,
            app_id: Some(platform::APP_ID.into()),
            // Linux: the top bar draws min/max/close itself instead of the window manager adding a second bar above
            // it. A compositor without client-side decorations keeps its own bar. Other platforms ignore this.
            window_decorations: Some(gpui::WindowDecorations::Client),
            ..Default::default()
        },
        cx,
        |window, cx| cx.new(|cx| Workspace::new(window, initial, cx)),
    )
    .expect("open window");
    let closing = workspace.clone();
    // Closing the window with live sessions asks first instead of silently killing them.
    window.update(cx, |_, window, cx| window.on_window_should_close(cx, move |window, cx| closing.update(cx, |ws, cx| ws.request_quit(window, cx)))).ok();
    (window, workspace)
}

/// Browser entry point: registers bundled fonts (the browser has no system fonts), initializes the exact same
/// GPUI theme/icons/keybindings as desktop, and opens the real `Workspace`.
#[cfg(not(native))]
pub fn run_web(fonts: Vec<std::borrow::Cow<'static, [u8]>>) {
    gpui_kit::application().with_assets(Assets).run(move |cx: &mut App| {
        cx.text_system().add_fonts(fonts).expect("load bundled web fonts");
        init_ui(cx);
        gpui_kit::component::Theme::update(cx, |theme| {
            theme.font_family = "Noto Sans".into();
            theme.mono_font_family = "Fira Mono".into();
        });
        let _ = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            cx.new(|cx| Workspace::new(window, vec![], cx))
        })
        .expect("open web workspace window");
        cx.activate(true);
    });
}
