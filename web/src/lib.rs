//! Responsive GPUI web client for m4code (desktop browser + mobile browser).
//! Compiles to `wasm32-unknown-unknown` via `./build.sh` and also runs natively via `cargo run --example native`.

mod transport;

use std::collections::HashMap;
use std::time::Duration;

use ::gpui::prelude::FluentBuilder;
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::component::text::TextView;
use gpui_kit::component::{ActiveTheme, h_flex, v_flex};
use gpui_kit::*;
use m4code_protocol::host::Welcome;
use m4code_protocol::rpc::{Call, HostFrame, HostNotification, Reply};
use m4code_protocol::session::{Command as SessionCommand, FollowUpMode, Mirror};
use m4code_protocol::thread::Entry;
use m4code_protocol::workspace::{SessionStatus, WorkspaceSnapshot};

use transport::{WebTransport, WsEvent};

const NARROW_BREAKPOINT: f32 = 720.0;

pub struct WebApp {
    transport: WebTransport,
    origin_input: Entity<InputState>,
    token_input: Entity<InputState>,
    composer: Entity<InputState>,
    welcome: Option<Welcome>,
    workspace: Option<WorkspaceSnapshot>,
    mirrors: HashMap<String, Mirror>,
    active_session: Option<String>,
    pending_session_subs: HashMap<u64, String>,
    status: String,
    drawer_open: bool,
    show_connect: bool,
}

impl WebApp {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let saved = transport::load_saved_host();
        let origin_input = cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder("https://machine.tailnet.ts.net:8734");
            state.set_value(&saved.origin, window, cx);
            state
        });
        let token_input = cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder("Token (optional if paired via cookie)");
            state.set_value(&saved.token, window, cx);
            state
        });
        let composer = cx.new(|cx| InputState::new(window, cx).placeholder("Send a message…"));

        // Poll incoming WebSocket frames pushed from browser callbacks.
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(50)).await;
                if this.update(cx, |app, cx| app.poll_ws(cx)).is_err() {
                    break;
                }
            }
        })
        .detach();

        let mut app = Self {
            transport: WebTransport::default(),
            origin_input,
            token_input,
            composer,
            welcome: None,
            workspace: None,
            mirrors: HashMap::new(),
            active_session: None,
            pending_session_subs: HashMap::new(),
            status: "Connecting…".into(),
            drawer_open: false,
            show_connect: false,
        };
        app.connect_from_inputs(cx);
        app
    }

    fn connect_from_inputs(&mut self, cx: &mut Context<Self>) {
        let origin = self.origin_input.read(cx).value().to_string();
        let token = self.token_input.read(cx).value().to_string();
        transport::save_host(&origin, &token);
        self.welcome = None;
        self.workspace = None;
        self.mirrors.clear();
        self.active_session = None;
        self.pending_session_subs.clear();
        match self.transport.connect(&origin, token) {
            Ok(()) => {
                self.status = "Connecting…".into();
                self.show_connect = false;
            }
            Err(why) => {
                self.status = why;
                self.show_connect = true;
            }
        }
        cx.notify();
    }

    fn poll_ws(&mut self, cx: &mut Context<Self>) {
        let events = self.transport.drain();
        if events.is_empty() {
            return;
        }
        for ev in events {
            match ev {
                WsEvent::Open => {
                    self.status = "Authenticating…".into();
                }
                WsEvent::Frame(HostFrame::Response { id, result }) => match result {
                    Ok(Reply::Welcome(w)) => {
                        self.status = format!("Connected to {}", w.machine);
                        self.welcome = Some(w);
                        self.transport.send(Call::WorkspaceSubscribe);
                    }
                    Ok(Reply::Workspace(ws)) => {
                        if self.active_session.is_none()
                            && let Some(first) = ws.sessions.first()
                        {
                            self.select_session(first.id.clone(), false);
                        }
                        self.workspace = Some(ws);
                    }
                    Ok(Reply::Session(snap)) => {
                        if let Some(sid) = self.pending_session_subs.remove(&id) {
                            self.mirrors.insert(sid, Mirror::new(*snap));
                        } else if let Some(sid) = self.active_session.clone() {
                            self.mirrors.insert(sid, Mirror::new(*snap));
                        }
                    }
                    Ok(_) => {}
                    Err(err) => {
                        self.status = err.message;
                        if err.kind == m4code_protocol::rpc::ErrorKind::Unauthorized {
                            self.show_connect = true;
                        }
                    }
                },
                WsEvent::Frame(HostFrame::Notification { notification }) => match notification {
                    HostNotification::WorkspaceChanged(ws) => {
                        self.workspace = Some(ws);
                    }
                    HostNotification::Session(notif) => {
                        let sid = notif.session().to_string();
                        if let Some(mirror) = self.mirrors.get_mut(&sid) {
                            if mirror.apply(&notif).is_err() {
                                // Sequence gap: re-subscribe to get a clean snapshot.
                                if let Some(req_id) = self.transport.send(Call::SessionSubscribe { session: sid.clone() }) {
                                    self.pending_session_subs.insert(req_id, sid);
                                }
                            }
                        }
                    }
                    HostNotification::TerminalScreen(_)
                    | HostNotification::TerminalExited { .. }
                    | HostNotification::LspMessage { .. } => {}
                },
                WsEvent::Closed(why) => {
                    self.status = format!("Disconnected: {why}");
                }
                WsEvent::Error(why) => {
                    self.status = if why.is_empty() { "Connection error".into() } else { why };
                }
            }
        }
        cx.notify();
    }

    fn select_session(&mut self, session_id: String, close_drawer: bool) {
        self.active_session = Some(session_id.clone());
        if close_drawer {
            self.drawer_open = false;
        }
        if let Some(req_id) = self.transport.send(Call::SessionSubscribe { session: session_id.clone() }) {
            self.pending_session_subs.insert(req_id, session_id);
        }
    }

    fn send_command(&mut self, cmd: SessionCommand) {
        let sid = cmd.session().to_string();
        self.transport.send(Call::SessionCommand(cmd));
        if let Some(req_id) = self.transport.send(Call::SessionSubscribe { session: sid.clone() }) {
            self.pending_session_subs.insert(req_id, sid);
        }
    }

    fn render_sidebar(&self, narrow: bool, cx: &mut Context<Self>) -> AnyElement {
        let theme = cx.theme();
        let machine = self
            .welcome
            .as_ref()
            .map(|w| w.machine.clone())
            .unwrap_or_else(|| "m4code".into());

        let mut list = v_flex().id("web-sidebar-list").flex_1().min_h_0().overflow_y_scroll().gap_1().p_2();
        if let Some(ws) = &self.workspace {
            if ws.sessions.is_empty() {
                list = list.child(
                    div()
                        .p_3()
                        .text_sm()
                        .text_color(theme.muted_foreground)
                        .child("No open sessions on this host."),
                );
            }
            for s in &ws.sessions {
                let sid = s.id.clone();
                let active = self.active_session.as_deref() == Some(s.id.as_str());
                let dot_color = match s.status {
                    SessionStatus::Working => theme.primary,
                    SessionStatus::Waiting => rgb(0xf59e0b).into(),
                    SessionStatus::Failed => rgb(0xef4444).into(),
                    _ => theme.muted_foreground,
                };
                list = list.child(
                    div()
                        .id(SharedString::from(format!("ws-sess-{sid}")))
                        .min_h(px(44.0))
                        .px_3()
                        .py_2()
                        .rounded_md()
                        .cursor_pointer()
                        .when(active, |d| d.bg(theme.secondary))
                        .hover(|d| d.bg(theme.secondary.opacity(0.6)))
                        .on_click(cx.listener(move |app, _: &ClickEvent, _w, cx| {
                            app.select_session(sid.clone(), narrow);
                            cx.notify();
                        }))
                        .child(
                            h_flex()
                                .items_center()
                                .gap_2()
                                .child(div().flex_none().w(px(8.0)).h(px(8.0)).rounded_full().bg(dot_color))
                                .child(
                                    v_flex()
                                        .flex_1()
                                        .min_w_0()
                                        .child(div().truncate().text_sm().child(s.title.clone()))
                                        .when_some(s.project_name.clone(), |d, proj| {
                                            d.child(div().truncate().text_xs().text_color(theme.muted_foreground).child(proj))
                                        }),
                                ),
                        ),
                );
            }
        } else {
            list = list.child(
                div()
                    .p_3()
                    .text_sm()
                    .text_color(theme.muted_foreground)
                    .child(self.status.clone()),
            );
        }

        let connect_panel = self.show_connect.then(|| {
            v_flex()
                .gap_2()
                .p_3()
                .border_t_1()
                .border_color(theme.border)
                .child(div().text_xs().text_color(theme.muted_foreground).child("Host URL"))
                .child(Input::new(&self.origin_input))
                .child(div().text_xs().text_color(theme.muted_foreground).child("Token"))
                .child(Input::new(&self.token_input))
                .child(
                    div()
                        .id("connect-btn")
                        .min_h(px(40.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded_md()
                        .bg(theme.primary)
                        .text_color(theme.primary_foreground)
                        .cursor_pointer()
                        .on_click(cx.listener(|app, _: &ClickEvent, _w, cx| app.connect_from_inputs(cx)))
                        .child("Connect"),
                )
        });

        v_flex()
            .h_full()
            .w(if narrow { px(290.0) } else { px(268.0) })
            .bg(theme.sidebar)
            .border_r_1()
            .border_color(theme.border)
            .child(
                h_flex()
                    .min_h(px(48.0))
                    .px_3()
                    .items_center()
                    .justify_between()
                    .border_b_1()
                    .border_color(theme.border)
                    .child(div().font_weight(FontWeight::SEMIBOLD).child(machine))
                    .child(
                        div()
                            .id("toggle-connect")
                            .min_h(px(36.0))
                            .px_2()
                            .flex()
                            .items_center()
                            .rounded_md()
                            .cursor_pointer()
                            .hover(|d| d.bg(theme.secondary))
                            .text_xs()
                            .text_color(theme.muted_foreground)
                            .on_click(cx.listener(|app, _: &ClickEvent, _w, cx| {
                                app.show_connect = !app.show_connect;
                                cx.notify();
                            }))
                            .child("Host"),
                    ),
            )
            .child(list)
            .children(connect_panel)
            .into_any_element()
    }

    fn render_thread(&self, narrow: bool, cx: &mut Context<Self>) -> AnyElement {
        let theme = cx.theme();
        let sid = self.active_session.clone();
        let mirror = sid.as_deref().and_then(|id| self.mirrors.get(id));
        let title = mirror
            .and_then(|m| m.snapshot.thread.title.clone())
            .or_else(|| {
                sid.as_deref().and_then(|id| {
                    self.workspace
                        .as_ref()
                        .and_then(|w| w.sessions.iter().find(|s| s.id == id))
                        .map(|s| s.title.clone())
                })
            })
            .unwrap_or_else(|| "m4code".into());
        let working = mirror.is_some_and(|m| m.snapshot.state.working);

        let topbar = h_flex()
            .min_h(px(48.0))
            .px_3()
            .gap_2()
            .items_center()
            .justify_between()
            .border_b_1()
            .border_color(theme.border)
            .child(
                h_flex()
                    .items_center()
                    .gap_2()
                    .min_w_0()
                    .flex_1()
                    .when(narrow, |d| {
                        d.child(
                            div()
                                .id("mobile-menu-btn")
                                .w(px(44.0))
                                .h(px(44.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .rounded_md()
                                .cursor_pointer()
                                .hover(|s| s.bg(theme.secondary))
                                .on_click(cx.listener(|app, _: &ClickEvent, _w, cx| {
                                    app.drawer_open = !app.drawer_open;
                                    cx.notify();
                                }))
                                .child("☰"),
                        )
                    })
                    .child(div().truncate().font_weight(FontWeight::SEMIBOLD).child(title)),
            )
            .when(working && sid.is_some(), |d| {
                let stop_id = sid.clone().unwrap_or_default();
                d.child(
                    div()
                        .id("web-stop-btn")
                        .min_h(px(36.0))
                        .px_3()
                        .flex()
                        .items_center()
                        .rounded_md()
                        .bg(rgb(0xef4444))
                        .text_color(rgb(0xffffff))
                        .cursor_pointer()
                        .on_click(cx.listener(move |app, _: &ClickEvent, _w, cx| {
                            app.send_command(SessionCommand::Cancel { session: stop_id.clone() });
                            cx.notify();
                        }))
                        .child("Stop"),
                )
            });

        let mut body = v_flex().id("web-thread-scroll").flex_1().min_h_0().overflow_y_scroll().gap_3().p_4();
        if let Some(mirror) = mirror {
            for (index, entry) in mirror.snapshot.thread.entries.iter().enumerate() {
                let el = match entry {
                    Entry::User(text) => div()
                        .p_3()
                        .rounded_md()
                        .bg(theme.secondary)
                        .border_1()
                        .border_color(theme.border)
                        .child(text.clone()),
                    Entry::Agent(text) => div()
                        .p_3()
                        .rounded_md()
                        .border_1()
                        .border_color(theme.border)
                        .child(TextView::markdown(("agent-msg", index), text.clone())),
                    Entry::Thought(text) => div()
                        .px_3()
                        .py_2()
                        .text_sm()
                        .text_color(theme.muted_foreground)
                        .child(text.clone()),
                    Entry::Tool(tool) => div()
                        .px_3()
                        .py_2()
                        .rounded_md()
                        .bg(theme.sidebar)
                        .border_1()
                        .border_color(theme.border)
                        .text_sm()
                        .text_color(theme.muted_foreground)
                        .child(format!("{} · {:?}", tool.title, tool.status)),
                    Entry::Notice { text, error, .. } => div()
                        .px_3()
                        .py_2()
                        .text_sm()
                        .text_color(if *error { rgb(0xef4444).into() } else { theme.muted_foreground })
                        .child(text.clone()),
                    Entry::WorkspaceBoundary(path) => div()
                        .text_xs()
                        .text_color(theme.muted_foreground)
                        .child(format!("Workspace: {}", path.display())),
                };
                body = body.child(el);
            }

            if let Some(session_id) = sid.clone() {
                for req in &mirror.snapshot.requests {
                    let mut card = v_flex()
                        .gap_2()
                        .p_3()
                        .rounded_md()
                        .bg(theme.sidebar)
                        .border_1()
                        .border_color(rgb(0xf59e0b))
                        .child(div().font_weight(FontWeight::SEMIBOLD).child(req.question.title.clone()));
                    let mut row = h_flex().flex_wrap().gap_2();
                    for opt in &req.question.options {
                        let s = session_id.clone();
                        let rid = req.id.clone();
                        let oid = opt.id.clone();
                        row = row.child(
                            div()
                                .id(SharedString::from(format!("web-opt-{rid}-{oid}")))
                                .min_h(px(40.0))
                                .px_3()
                                .flex()
                                .items_center()
                                .rounded_md()
                                .bg(theme.primary)
                                .text_color(theme.primary_foreground)
                                .cursor_pointer()
                                .on_click(cx.listener(move |app, _: &ClickEvent, _w, cx| {
                                    app.send_command(SessionCommand::Answer {
                                        session: s.clone(),
                                        request: rid.clone(),
                                        options: vec![oid.clone()],
                                        text: None,
                                        decline: false,
                                    });
                                    cx.notify();
                                }))
                                .child(opt.name.clone()),
                        );
                    }
                    let s = session_id.clone();
                    let rid = req.id.clone();
                    row = row.child(
                        div()
                            .id(SharedString::from(format!("web-decline-{rid}")))
                            .min_h(px(40.0))
                            .px_3()
                            .flex()
                            .items_center()
                            .rounded_md()
                            .bg(theme.secondary)
                            .cursor_pointer()
                            .on_click(cx.listener(move |app, _: &ClickEvent, _w, cx| {
                                app.send_command(SessionCommand::Answer {
                                    session: s.clone(),
                                    request: rid.clone(),
                                    options: vec![],
                                    text: None,
                                    decline: true,
                                });
                                cx.notify();
                            }))
                            .child("Decline"),
                    );
                    card = card.child(row);
                    body = body.child(card);
                }
            }
        } else {
            body = body.child(
                v_flex()
                    .gap_2()
                    .p_4()
                    .child(div().font_weight(FontWeight::SEMIBOLD).child("m4code Web"))
                    .child(div().text_sm().text_color(theme.muted_foreground).child(self.status.clone())),
            );
        }

        let composer = sid.map(|session_id| {
            h_flex()
                .gap_2()
                .p_3()
                .border_t_1()
                .border_color(theme.border)
                .child(div().flex_1().min_w_0().child(Input::new(&self.composer)))
                .child(
                    div()
                        .id("web-send-btn")
                        .min_h(px(44.0))
                        .px_4()
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded_md()
                        .bg(theme.primary)
                        .text_color(theme.primary_foreground)
                        .cursor_pointer()
                        .on_click(cx.listener(move |app, _: &ClickEvent, window, cx| {
                            let text = app.composer.read(cx).value().to_string();
                            if text.trim().is_empty() {
                                return;
                            }
                            app.composer.update(cx, |s, cx| s.set_value("", window, cx));
                            app.send_command(SessionCommand::Prompt {
                                session: session_id.clone(),
                                text,
                                follow_up: FollowUpMode::Queue,
                                attachments: vec![],
                            });
                            cx.notify();
                        }))
                        .child("Send"),
                )
        });

        v_flex()
            .flex_1()
            .min_w_0()
            .h_full()
            .child(topbar)
            .child(body)
            .children(composer)
            .into_any_element()
    }
}

impl Render for WebApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let width = f32::from(window.viewport_size().width);
        let narrow = width < NARROW_BREAKPOINT;

        div()
            .relative()
            .size_full()
            .flex()
            .bg(theme.background)
            .text_color(theme.foreground)
            .when(!narrow, |d| d.child(self.render_sidebar(false, cx)))
            .child(self.render_thread(narrow, cx))
            .when(narrow && self.drawer_open, |d| {
                d.child(
                    div()
                        .id("web-drawer-scrim")
                        .absolute()
                        .inset_0()
                        .flex()
                        .bg(rgba(0x00000088))
                        .on_mouse_down(MouseButton::Left, cx.listener(|app, _: &MouseDownEvent, _w, cx| {
                            app.drawer_open = false;
                            cx.notify();
                        }))
                        .child(
                            div()
                                .id("web-drawer-panel")
                                .h_full()
                                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                .child(self.render_sidebar(true, cx)),
                        ),
                )
            })
    }
}

/// The browser has no system fonts: GPUI's web text system starts empty and draws only what the app adds.
#[cfg(target_family = "wasm")]
fn load_fonts(cx: &mut App) {
    use std::borrow::Cow;
    cx.text_system()
        .add_fonts(vec![
            Cow::Borrowed(include_bytes!("../fonts/NotoSans-Regular.ttf").as_slice()),
            Cow::Borrowed(include_bytes!("../fonts/FiraMono-Medium.ttf").as_slice()),
        ])
        .expect("load the bundled fonts");
    gpui_kit::component::Theme::update(cx, |theme| {
        theme.font_family = "Noto Sans".into();
        theme.mono_font_family = "Fira Mono".into();
    });
}

pub fn run() {
    application().run(|cx: &mut App| {
        gpui_kit::init(cx);
        #[cfg(target_family = "wasm")]
        load_fonts(cx);
        gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            cx.new(|cx| WebApp::new(window, cx))
        })
        .expect("open the web window");
        cx.activate(true);
    });
}

#[cfg(target_family = "wasm")]
#[wasm_bindgen::prelude::wasm_bindgen(start)]
pub fn start() {
    gpui_kit::platform::web_init();
    run();
}
