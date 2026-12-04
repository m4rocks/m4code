//! The root `Render`: the top bar, the update banner, the shown session and its shell panel, and where the sidebars,
//! the Welcome screen (`home`), the overlays (`overlays`) and the dropdowns (`workspace_pickers`) go.

use gpui::{
    AnyElement, ClickEvent, Context, FontWeight, InteractiveElement, IntoElement, KeyDownEvent, MouseButton, MouseDownEvent,
    ParentElement, Render, StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder,
    px,
};

use crate::harness::defaults::Effort;
use crate::app::{
    Act, CloseSession, FocusSearch, GitOp, GitPickerTarget, ImportProject, Main, NewSession, NextSession, OpenGithub, OpenPalette, OpenSettings, PrevSession, SessionView, ShellDrag, SwapFocus, ToggleEditor, ToggleRight, ToggleShell, ToggleSidebar, Workspace, WorkspacePicker, SHELL_HEIGHT,
};
use gpui_kit::component::TitleBar;
use crate::panels::theme::{self, theme};
use crate::updater::Status;
use gpui_kit::assets::IconName;
use crate::panels::widgets::{fade_in, short_path};
use crate::panels::ui::button as btn;
use crate::panels::ui::button::icon_button;
use crate::panels::ui::button::icon_button_disabled;

impl Workspace {
    // ------------------------------------------------------------------ top bar

    fn render_topbar(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let crate::panels::inspector::Shown { rec, cwd, .. } = self.shown();
        let editor_available = self.editor_owner().is_some();

        let title = rec.as_ref().map(|r| r.display_title().to_string()).unwrap_or_else(|| "m4code".into());
        // `.occlude()` on both groups: the bar is a Windows drag (HTCAPTION) area, which would otherwise swallow clicks on the buttons inside it.
        // The top bar spans the window and is drawn as the window background, not as a panel. macOS keeps its
        // traffic lights at the left (they are hidden in fullscreen); Windows/Linux get min/max/close at the right.
        let left_pad = if cfg!(target_os = "macos") && !window.is_fullscreen() { 80.0 } else { 10.0 };
        TitleBar::new()
            // Linux draws its own close button, which would otherwise drop the window without asking about working
            // sessions or saving the layout. Going through Quit is the same path as Ctrl+Q and the OS close.
            .on_close_window(|_, window, cx| window.dispatch_action(Box::new(crate::app::Quit), cx))
            .h(px(theme::TOPBAR_HEIGHT))
            .pl(px(left_pad))
            .bg(theme().window)
            .border_b_0()
            // TitleBar's inner row can't shrink below its in-flow content's width, so a long title would push
            // the right-hand buttons out of view. An absolute overlay takes the content out of that sizing.
            .child(div().absolute().size_full().flex().items_center().justify_between().pr(px(theme::PANEL_GAP)).child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .flex_1()
                    .min_w_0()
                    .overflow_hidden()
                    // No `.occlude()` here: the title and the empty space stay part of the drag area; the buttons occlude themselves.
                    .child(
                        icon_button("toggle-sidebar", IconName::PanelLeft)
                            .occlude()
                            .on_click(cx.listener(|ws, _: &ClickEvent, _w, cx| ws.toggle_left(cx))),
                    )
                    .child(self.render_host_switcher_pill(cx))
                    .child(
                        div()
                            .min_w_0()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_ellipsis()
                            .text_size(crate::panels::scale::px(13.0))
                            .font_weight(FontWeight::MEDIUM)
                            .child(title),
                    )
                    .when_some(cwd, |d, p| {
                        d.child(
                            div()
                                .min_w_0()
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .text_ellipsis()
                                .text_size(crate::panels::scale::px(11.5))
                                .text_color(theme().subtle_foreground)
                                .child(short_path(&p)),
                        )
                    })
            )
            .child(
                div()
                    .flex()
                    .flex_none()
                    .items_center()
                    .occlude()
                    .child(if editor_available {
                        icon_button("toggle-editor", IconName::FileCode).on_click(cx.listener(|ws, _: &ClickEvent, window, cx| ws.act(Act::ToggleEditor, window, cx)))
                    } else {
                        icon_button_disabled("toggle-editor", IconName::FileCode)
                    })
                    .child(icon_button("toggle-shell", IconName::PanelBottom).on_click(cx.listener(|ws, _: &ClickEvent, window, cx| ws.toggle_shell_here(window, cx))))
                    .child(icon_button("toggle-right", IconName::PanelRight).on_click(cx.listener(|ws, _: &ClickEvent, window, cx| ws.toggle_right(window, cx)))),
            ))
    }

    fn render_host_switcher_pill(&self, cx: &mut Context<Self>) -> AnyElement {
        let scaled = crate::panels::scale::px;
        let (label, dot_color, is_remote) = if let Some(host) = self.remote_hosts.active_remote_host() {
            let color = if host.online { theme().success } else { theme().warning };
            (host.paired.machine.clone(), color, true)
        } else {
            #[cfg(native)]
            {
                let color = if self.remote.running() { theme().success } else { theme().subtle_foreground };
                (self.remote.machine.clone(), color, false)
            }
            #[cfg(not(native))]
            {
                let label = if !self.remote.machine.is_empty() {
                    self.remote.machine.clone()
                } else {
                    "Connecting…".into()
                };
                (label, theme().warning, true)
            }
        };
        let open = matches!(self.picker_kind(), Some(WorkspacePicker::HostSwitcher));
        let anchor = crate::panels::widgets::Anchor::default();
        div()
            .id("host-switcher-pill")
            .relative()
            .occlude()
            .flex_none()
            .flex()
            .items_center()
            .gap(px(5.0))
            .h(px(24.0))
            .px(px(8.0))
            .rounded(px(6.0))
            .cursor_pointer()
            .border_1()
            .border_color(if is_remote { theme().primary.opacity(0.45) } else { theme().border })
            .bg(if open {
                theme().row_active
            } else if is_remote {
                theme().primary.opacity(0.12)
            } else {
                theme().inset
            })
            .hover(|s| s.bg(theme().row_hover))
            .child(anchor.probe())
            .on_click(cx.listener(move |ws, _: &ClickEvent, window, cx| {
                ws.open_host_switcher_picker(anchor.below(), window, cx);
            }))
            .child(div().flex_none().size(px(6.0)).rounded_full().bg(dot_color))
            .child(
                div()
                    .max_w(px(120.0))
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_ellipsis()
                    .text_size(scaled(11.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(theme().foreground)
                    .child(label),
            )
            .child(crate::panels::widgets::icon(IconName::ChevronDown, 10.0).text_color(theme().subtle_foreground))
            .into_any_element()
    }

    #[cfg(not(native))]
    fn render_web_connect_screen(&mut self, window: &mut Window, cx: &mut Context<Self>) -> gpui::Stateful<gpui::Div> {
        use gpui_kit::component::input::Input;
        self.ensure_web_connect_inputs(window, cx);
        let scaled = crate::panels::scale::px;
        let toast = self.render_toast(cx);
        let origin_input = self.remote.connect_origin.clone();
        let code_input = self.remote.connect_code.clone();
        let error = self.remote.error.clone();
        let reconnecting = self.remote.next_reconnect_at.is_some();
        let target_origin = self.remote.config.origin.clone();

        let saved_hosts: Vec<_> = self
            .remote
            .paired_hosts
            .iter()
            .filter(|h| !h.host_id.is_empty())
            .cloned()
            .collect();

        let status_row = if let Some(err) = error {
            div()
                .px(px(12.0))
                .py(px(10.0))
                .rounded(px(8.0))
                .bg(theme().destructive_subtle)
                .border_1()
                .border_color(theme().destructive_subtle_border)
                .flex()
                .items_center()
                .justify_between()
                .gap(px(10.0))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(
                            div()
                                .text_size(scaled(12.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(theme().foreground)
                                .child(err),
                        )
                        .when(reconnecting, |d| {
                            d.child(
                                div()
                                    .text_size(scaled(11.0))
                                    .text_color(theme().muted_foreground)
                                    .child("Retrying automatically…"),
                            )
                        }),
                )
                .child(
                    btn::text("web-connect-retry", "Retry", false)
                        .flex_none()
                        .on_click(cx.listener(|ws, _: &ClickEvent, _, cx| ws.retry_web_connect(cx))),
                )
                .into_any_element()
        } else {
            div()
                .px(px(12.0))
                .py(px(10.0))
                .rounded(px(8.0))
                .bg(theme().inset)
                .border_1()
                .border_color(theme().panel_border)
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(crate::panels::ui::spinner::spinner("web-connecting-spin", 12.0))
                .child(
                    div()
                        .text_size(scaled(12.0))
                        .text_color(theme().muted_foreground)
                        .child(format!("Connecting to {target_origin}…")),
                )
                .into_any_element()
        };

        let mut card = div()
            .w_full()
            .max_w(px(440.0))
            .p(px(24.0))
            .rounded(px(12.0))
            .bg(theme().card)
            .border_1()
            .border_color(theme().panel_border)
            .flex()
            .flex_col()
            .gap(px(16.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        div()
                            .text_size(scaled(18.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(theme().foreground)
                            .child("Connect to m4code"),
                    )
                    .child(
                        div()
                            .text_size(scaled(12.5))
                            .text_color(theme().muted_foreground)
                            .child("Pair with a running desktop host to access sessions, projects, and settings."),
                    ),
            )
            .child(status_row)
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .when_some(origin_input, |d, input| {
                        d.child(
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(4.0))
                                .child(
                                    div()
                                        .text_size(scaled(11.5))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(theme().muted_foreground)
                                        .child("Desktop address"),
                                )
                                .child(Input::new(&input)),
                        )
                    })
                    .when_some(code_input, |d, input| {
                        d.child(
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(4.0))
                                .child(
                                    div()
                                        .text_size(scaled(11.5))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(theme().muted_foreground)
                                        .child("Pairing code (or paste pairing link)"),
                                )
                                .child(Input::new(&input)),
                        )
                    })
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .pt(px(2.0))
                            .child(
                                btn::text("web-connect-submit", "Connect", true)
                                    .on_click(cx.listener(|ws, _: &ClickEvent, _, cx| ws.submit_web_connect(cx))),
                            )
                            .child(
                                btn::leading("web-connect-paste", IconName::Link, "Pair from clipboard", false)
                                    .on_click(cx.listener(|ws, _: &ClickEvent, _, cx| {
                                        let Some(text) = cx.read_from_clipboard().and_then(|c| c.text()) else {
                                            ws.toast("Clipboard is empty. Copy a pairing link from desktop Settings → Remote access.", cx);
                                            return;
                                        };
                                        if let Some((origin, code)) = text.trim().split_once("#pair=")
                                            && !origin.is_empty()
                                            && !code.trim().is_empty()
                                        {
                                            ws.pair_remote_host(origin.trim_end_matches('/').to_string(), code.trim().to_string(), cx);
                                            ws.toast("Pairing with desktop…", cx);
                                        } else {
                                            ws.toast("Clipboard does not contain an m4code pairing link (https://…/#pair=CODE).", cx);
                                        }
                                    })),
                            ),
                    ),
            );

        if !saved_hosts.is_empty() {
            let mut list = div().flex().flex_col().gap(px(6.0)).child(
                div()
                    .text_size(scaled(10.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(theme().subtle_foreground)
                    .child("SAVED DESKTOPS"),
            );
            for (i, host) in saved_hosts.into_iter().enumerate() {
                let hid = host.host_id.clone();
                list = list.child(
                    div()
                        .id(gpui::SharedString::from(format!("web-saved-host-{i}")))
                        .px(px(12.0))
                        .py(px(8.0))
                        .rounded(px(8.0))
                        .bg(theme().inset)
                        .border_1()
                        .border_color(theme().panel_border)
                        .cursor_pointer()
                        .hover(|s| s.bg(theme().row_hover))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(8.0))
                        .on_click(cx.listener(move |ws, _: &ClickEvent, _, cx| {
                            ws.switch_active_host(
                                crate::remote::hosts::ActiveHost::Remote(m4code_protocol::path::HostId::from(hid.as_str())),
                                cx,
                            );
                        }))
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .min_w_0()
                                .child(div().text_size(scaled(12.5)).font_weight(FontWeight::MEDIUM).text_color(theme().foreground).child(host.machine))
                                .child(div().text_size(scaled(11.0)).text_color(theme().muted_foreground).child(host.origin)),
                        )
                        .child(div().text_size(scaled(11.5)).text_color(theme().primary).child("Connect")),
                );
            }
            card = card.child(list);
        }

        card = card.child(
            div()
                .text_size(scaled(11.5))
                .text_color(theme().subtle_foreground)
                .child("On your desktop m4code, open Settings → Remote access and click Show QR code or Copy link."),
        );

        div()
            .id("web-connect-root")
            .size_full()
            .bg(theme().window)
            .text_color(theme().foreground)
            .flex()
            .items_center()
            .justify_center()
            .p(px(16.0))
            .child(card)
            .children(toast)
    }

    fn render_update_banner(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (text, action) = match &self.update.status {
            Status::Available { version } => (format!("m4code {version} is available"), Some(("Download", Act::InstallUpdate))),
            Status::Downloading => ("Downloading update…".to_string(), None),
            Status::Ready { version } => (format!("m4code {version} is ready"), Some(("Restart to update", Act::InstallUpdate))),
            _ => return None,
        };
        Some(
            crate::panels::ui::notice::notice(text, crate::panels::ui::alert::Tone::Default)
                .flex_none()
                .when_some(action, |d, (label, act)| {
                    d.child(btn::text("update-action", label, true).h(px(22.0)).on_click(cx.listener(move |ws, _: &ClickEvent, window, cx| {
                        ws.act(act.clone(), window, cx)
                    })))
                })
                .into_any_element(),
        )
    }

    // ------------------------------------------------------------------ the shown session

    /// Keep the shown session's branch chip in step with its folder, git work and the open dialog.
    fn sync_chat_state(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let crate::panels::inspector::Shown { rec, cwd, project } = self.shown();
        let Some(rec) = rec else { return };
        let Some(thread) = self.live_view(&rec.id).and_then(|v| v.thread()).cloned() else { return };
        thread.update(cx, |view, cx| view.set_viewing(window.is_window_active(), cx));
        let switching = self.switching_worktree.get(&rec.id).cloned();
        let chip = project.as_ref().zip(cwd.as_deref()).and_then(|(p, c)| {
            let g = p.git.as_ref()?;
            let (primary, linked) = if let Some(target) = switching.as_deref() {
                let name = if g.is_main(target) {
                    g.branch_at(target).map(str::to_string).unwrap_or_else(|| "main".into())
                } else {
                    target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "worktree".into())
                };
                (name, None)
            } else {
                let linked = (!g.is_main(c)).then(|| crate::git::worktree::label(g, c)).flatten();
                let primary = g.branch_at(c).map(str::to_string).or_else(|| crate::git::worktree::label(g, c))?;
                (primary, linked)
            };
            Some(crate::thread::GitChip {
                primary,
                linked,
                busy: switching.is_some() || matches!(self.git_busy, Some(GitOp::Branch | GitOp::Worktree)),
                open: matches!(self.git_picker(), Some(gp) if gp.target == GitPickerTarget::Session),
            })
        });
        let chip = chip.or_else(|| {
            let thread = thread.read(cx);
            if switching.is_some() || thread.is_loading() { thread.git.clone() } else { None }
        });
        let background: Vec<crate::thread::BackgroundTask> = self
            .live
            .iter()
            .filter(|l| l.view.is_running(cx))
            .filter_map(|l| {
                let child = self.store.session(&l.id)?;
                if child.agent.as_ref()?.parent_session.as_deref() != Some(rec.id.as_str()) {
                    return None;
                }
                let waiting = l.view.thread().is_some_and(|t| t.read(cx).is_waiting());
                let working = l.view.is_working(cx) || l.view.is_loading(cx);
                (working || waiting).then(|| crate::thread::BackgroundTask {
                    id: child.id.clone(),
                    label: child.display_title().to_string(),
                    waiting,
                })
            })
            .collect();
        let (harness, model_id) = {
            let t = thread.read(cx);
            (t.harness, t.thread.option("model").map(|o| o.current.clone()))
        };
        let usage_limit = self.usage_for_harness_model(harness, model_id.as_deref())
            .and_then(|u| crate::thread::exhausted_usage(&u, crate::store::now()));
        let fallback_model = self.best_fallback_model(harness);
        let auto_handoff = self.store.data.settings.auto_handoff_on_limit;
        if thread.read(cx).git != chip
            || thread.read(cx).background != background
            || thread.read(cx).usage_limit != usage_limit
            || thread.read(cx).fallback_model != fallback_model
            || thread.read(cx).auto_handoff_on_limit != auto_handoff
        {
            thread.update(cx, |t, cx| {
                t.git = chip;
                t.background = background;
                t.usage_limit = usage_limit;
                t.fallback_model = fallback_model;
                t.auto_handoff_on_limit = auto_handoff;
                cx.notify();
            });
        }
    }

    fn render_session(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        self.sync_chat_state(window, cx);
        let blank = || div().size_full().bg(theme().background).into_any_element();
        let Some(id) = self.active.clone() else { return blank() };
        let Some(view) = self.live_view(&id).cloned() else { return blank() };
        let term = match view {
            SessionView::Thread(v) => v.into_any_element(),
            SessionView::Terminal(v) => v.into_any_element(),
        };
        let strip = self.subagent_strip(&id, cx);

        let pane = fade_in(
            div()
                .id("pane")
                .relative()
                .flex()
                .flex_col()
                .flex_1()
                .min_w_0()
                .min_h_0()
                .bg(theme().background)
                .children(strip.map(|strip| div().flex_none().px(px(6.0)).pt(px(6.0)).child(strip)))
                .child(div().flex_1().min_h_0().p(px(6.0)).child(term)),
            format!("pane-in-{id}"),
            150,
            0.4,
        );
        pane.into_any_element()
    }

    /// Above a subagent's chat: the way back to its parent, then which agent this is and where it stands, so its chat
    /// is never mistaken for the parent's.
    fn subagent_strip(&self, id: &str, cx: &mut Context<Self>) -> Option<AnyElement> {
        let record = self.store.session(id)?;
        let meta = record.agent.as_ref()?;
        let parent_id = meta.parent_session.clone()?;
        let parent = self.store.session(&parent_id).map(|p| p.display_title().to_string());
        let state = self.subagent_state(id, cx);
        let ellipsis = |d: gpui::Div| d.min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis();
        let back = div()
            .id("subagent-back")
            .flex()
            .items_center()
            .gap(px(6.0))
            .min_w_0()
            .max_w(gpui::relative(0.45))
            .h(px(24.0))
            .px(px(6.0))
            .rounded(px(6.0))
            .text_color(theme().muted_foreground)
            .child(crate::panels::widgets::icon(IconName::ArrowLeft, 13.0))
            .child(ellipsis(div()).child(parent.clone().unwrap_or_else(|| "Parent session".into())))
            .when(parent.is_some(), |d| {
                d.cursor_pointer()
                    .hover(|s| s.bg(theme().row_hover).text_color(theme().foreground))
                    .on_click(cx.listener(move |ws, _: &ClickEvent, window, cx| ws.act(Act::Select(parent_id.clone()), window, cx)))
            });
        let failed = state == crate::app::SubagentState::Failed;
        Some(
            div()
                .flex()
                .items_center()
                .gap(px(6.0))
                .h(px(32.0))
                .px(px(4.0))
                .rounded(px(theme::PANEL_RADIUS))
                .border_1()
                .border_color(theme().panel_border)
                .bg(theme().background)
                .text_size(crate::panels::scale::px(12.0))
                .child(back)
                .child(div().flex_none().text_color(theme().subtle_foreground).child("/"))
                .child(crate::panels::logos::draw(crate::panels::logos::for_harness(meta.harness), 12.0, theme().muted_foreground))
                .child(ellipsis(div().flex_1()).text_color(theme().foreground).child(record.display_title().to_string()))
                .child(
                    div()
                        .flex_none()
                        .flex()
                        .items_center()
                        .gap(px(5.0))
                        .pr(px(6.0))
                        .text_color(if failed { theme().destructive } else { theme().subtle_foreground })
                        .child(crate::panels::widgets::subagent_state_icon(state, 12.0))
                        .child(state.label()),
                )
                .into_any_element(),
        )
    }

    /// The session's shell as its own panel under the main one: same gutter, rounding, grip and slide as the sidebars.
    fn render_shell(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let id = self.shell_owner();
        let (view, full, open) = self.shells.get(&id).map(|p| (p.view.clone(), p.height, p.open))?;
        let target = if open { full } else { 0.0 };
        if self.shell_drag.is_some() {
            self.shell_h.snap(target);
        }
        let height = self.shell_h.to(target, window);
        if height < 0.5 {
            return None;
        }
        // The top edge is the drag handle, with a small grip in the gutter.
        let handle_center = theme::PANEL_GAP / 2.0 + 3.0;
        let handle = div()
            .id("shell-resize")
            .group("shell-resize")
            .absolute()
            .left_0()
            .top(px(-handle_center))
            .w_full()
            .h(px(6.0))
            .flex()
            .items_center()
            .justify_center()
            .cursor_row_resize()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |ws, ev: &MouseDownEvent, _w, cx| {
                    let height = ws.shells.get(&id).map_or(SHELL_HEIGHT, |p| p.height);
                    ws.shell_drag = Some(ShellDrag { id: id.clone(), y: f32::from(ev.position.y), height });
                    cx.notify();
                }),
            )
            .child(div().w(px(28.0)).h(px(2.0)).rounded_full().bg(theme().resize_handle).group_hover("shell-resize", |s| s.bg(theme().resize_handle_hover)));
        let has_chat = self.active_id().and_then(|active| self.live_view(active)).and_then(|v| v.thread()).is_some();
        let shell_title = view
            .read(cx)
            .title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(|t| format!("Shell · {t}"))
            .unwrap_or_else(|| "Shell".to_string());
        let send_btn = if has_chat {
            icon_button("shell-send-to-chat", IconName::MessageSquare)
                .tooltip(crate::panels::ui::tooltip::tooltip("Send selection or recent output to chat"))
                .on_click(cx.listener(|ws, _: &ClickEvent, window, cx| ws.send_shell_to_chat(window, cx)))
        } else {
            icon_button_disabled("shell-send-to-chat", IconName::MessageSquare)
                .tooltip(crate::panels::ui::tooltip::tooltip("Open a chat session to send shell output"))
        };
        let header = div()
            .flex_none()
            .h(px(28.0))
            .px(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(6.0))
            .border_b_1()
            .border_color(theme().panel_border)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .min_w_0()
                    .text_size(crate::panels::scale::px(11.5))
                    .text_color(theme().muted_foreground)
                    .child(crate::panels::widgets::icon(IconName::Terminal, 12.0))
                    .child(
                        div()
                            .min_w_0()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_ellipsis()
                            .child(shell_title),
                    ),
            )
            .child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(2.0))
                    .child(send_btn)
                    .child(
                        icon_button("shell-close", IconName::X)
                            .tooltip(crate::panels::ui::tooltip::tooltip("Hide shell"))
                            .on_click(cx.listener(|ws, _: &ClickEvent, window, cx| ws.toggle_shell_here(window, cx))),
                    ),
            );
        Some(
            div()
                .flex()
                .flex_col()
                .flex_none()
                .h(px(height + theme::PANEL_GAP))
                .overflow_hidden()
                .justify_end()
                .child(div().flex_none().h(px(theme::PANEL_GAP)))
                .child(
                    div()
                        .id("shell-panel")
                        .relative()
                        .flex_none()
                        .h(px(full))
                        .child(
                            div()
                                .size_full()
                                .flex()
                                .flex_col()
                                .rounded(px(theme::PANEL_RADIUS))
                                .overflow_hidden()
                                .border_1()
                                .border_color(theme().panel_border)
                                .bg(theme().background)
                                .child(header)
                                .child(div().flex_1().min_h_0().p(px(6.0)).child(view)),
                        )
                        .child(handle),
                )
                .into_any_element(),
        )
    }

    fn render_remote_session(
        &self,
        key: &m4code_protocol::path::SessionKey,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        use gpui_kit::component::input::Input;
        use m4code_protocol::session::{Command as SCommand, FollowUpMode};
        use m4code_protocol::thread::Entry;

        let machine = self
            .remote_hosts
            .hosts
            .get(key.host.as_str())
            .map(|h| h.paired.machine.clone())
            .unwrap_or_else(|| key.host.0.clone());
        let mirror = self.remote_hosts.mirrors.get(key);
        let title = mirror
            .and_then(|m| m.snapshot.thread.title.clone())
            .unwrap_or_else(|| key.id.clone());
        let working = mirror.is_some_and(|m| m.snapshot.state.working);
        let branch = mirror.and_then(|m| m.snapshot.state.branch.clone());

        let header = div()
            .flex()
            .items_center()
            .justify_between()
            .px(px(14.0))
            .py(px(10.0))
            .border_b_1()
            .border_color(theme().border)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .px(px(6.0))
                            .py(px(2.0))
                            .rounded(px(4.0))
                            .bg(theme().accent.opacity(0.18))
                            .text_size(crate::panels::scale::px(11.0))
                            .text_color(theme().accent)
                            .child(machine),
                    )
                    .child(
                        div()
                            .text_size(crate::panels::scale::px(13.5))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(theme().foreground)
                            .child(title),
                    )
                    .when_some(branch, |d, b| {
                        d.child(
                            div()
                                .text_size(crate::panels::scale::px(11.5))
                                .text_color(theme().muted_foreground)
                                .child(b),
                        )
                    }),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .when(working, |d| {
                        let k = key.clone();
                        let sid = key.id.clone();
                        d.child(
                            crate::panels::ui::button::text("remote-cancel", "Stop", false).on_click(cx.listener(
                                move |ws, _: &ClickEvent, _w, cx| {
                                    ws.send_remote_command(k.clone(), SCommand::Cancel { session: sid.clone() }, cx);
                                },
                            )),
                        )
                    })
                    .child(
                        crate::panels::ui::button::text("remote-back-local", "Back", false).on_click(cx.listener(
                            |ws, _: &ClickEvent, _w, cx| {
                                ws.remote_hosts.active_remote = None;
                                cx.notify();
                            },
                        )),
                    ),
            );

        let mut body = div().id("remote-thread-body").flex_1().min_h_0().overflow_y_scroll().p(px(16.0)).flex().flex_col().gap(px(10.0));
        if let Some(mirror) = mirror {
            for entry in &mirror.snapshot.thread.entries {
                let row = match entry {
                    Entry::User(text) => div()
                        .self_end()
                        .max_w(px(680.0))
                        .px(px(12.0))
                        .py(px(8.0))
                        .rounded(px(8.0))
                        .bg(theme().row_active)
                        .text_size(crate::panels::scale::px(13.0))
                        .text_color(theme().foreground)
                        .child(text.clone()),
                    Entry::Agent(text) => div()
                        .max_w(px(760.0))
                        .text_size(crate::panels::scale::px(13.0))
                        .text_color(theme().foreground)
                        .child(text.clone()),
                    Entry::Thought(text) => div()
                        .max_w(px(760.0))
                        .text_size(crate::panels::scale::px(12.0))
                        .text_color(theme().muted_foreground)
                        .child(text.clone()),
                    Entry::Tool(tool) => div()
                        .max_w(px(760.0))
                        .px(px(10.0))
                        .py(px(6.0))
                        .rounded(px(6.0))
                        .border_1()
                        .border_color(theme().border)
                        .bg(theme().sidebar)
                        .text_size(crate::panels::scale::px(12.0))
                        .text_color(theme().muted_foreground)
                        .child(format!("{} · {:?}", tool.title, tool.status)),
                    Entry::Notice { text, error, .. } => div()
                        .text_size(crate::panels::scale::px(12.0))
                        .text_color(if *error { theme().destructive } else { theme().muted_foreground })
                        .child(text.clone()),
                    Entry::WorkspaceBoundary(path) => div()
                        .text_size(crate::panels::scale::px(11.0))
                        .text_color(theme().muted_foreground)
                        .child(format!("Workspace: {}", path.display())),
                };
                body = body.child(row);
            }

            for req in &mirror.snapshot.requests {
                let mut card = div()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .p(px(12.0))
                    .rounded(px(8.0))
                    .border_1()
                    .border_color(theme().warning)
                    .bg(theme().sidebar)
                    .child(
                        div()
                            .text_size(crate::panels::scale::px(13.0))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(theme().foreground)
                            .child(req.question.title.clone()),
                    );
                let mut actions = div().flex().flex_wrap().gap(px(6.0));
                for opt in &req.question.options {
                    let k = key.clone();
                    let sid = key.id.clone();
                    let req_id = req.id.clone();
                    let opt_id = opt.id.clone();
                    actions = actions.child(
                        crate::panels::ui::button::text(
                            format!("remote-opt-{req_id}-{opt_id}"),
                            opt.name.clone(),
                            false,
                        )
                        .on_click(cx.listener(move |ws, _: &ClickEvent, _w, cx| {
                            ws.send_remote_command(
                                k.clone(),
                                SCommand::Answer {
                                    session: sid.clone(),
                                    request: req_id.clone(),
                                    options: vec![opt_id.clone()],
                                    text: None,
                                    decline: false,
                                },
                                cx,
                            );
                        })),
                    );
                }
                let k = key.clone();
                let sid = key.id.clone();
                let req_id = req.id.clone();
                actions = actions.child(
                    crate::panels::ui::button::text(format!("remote-decline-{req_id}"), "Decline", false).on_click(
                        cx.listener(move |ws, _: &ClickEvent, _w, cx| {
                            ws.send_remote_command(
                                k.clone(),
                                SCommand::Answer {
                                    session: sid.clone(),
                                    request: req_id.clone(),
                                    options: vec![],
                                    text: None,
                                    decline: true,
                                },
                                cx,
                            );
                        }),
                    ),
                );
                card = card.child(actions);
                body = body.child(card);
            }
        } else {
            body = body.child(
                div()
                    .text_size(crate::panels::scale::px(13.0))
                    .text_color(theme().muted_foreground)
                    .child("Loading remote session…"),
            );
        }

        let k_send = key.clone();
        let sid_send = key.id.clone();
        let composer = div()
            .flex()
            .items_center()
            .gap(px(8.0))
            .p(px(10.0))
            .border_t_1()
            .border_color(theme().border)
            .child(div().flex_1().min_w_0().child(Input::new(&self.remote_composer)))
            .child(
                crate::panels::ui::button::text("remote-send", "Send", true).on_click(cx.listener(
                    move |ws, _: &ClickEvent, window, cx| {
                        let text = ws.remote_composer.read(cx).value().to_string();
                        if text.trim().is_empty() {
                            return;
                        }
                        ws.remote_composer.update(cx, |s, cx| s.set_value("", window, cx));
                        ws.send_remote_command(
                            k_send.clone(),
                            SCommand::Prompt {
                                session: sid_send.clone(),
                                text,
                                follow_up: FollowUpMode::Queue,
                                attachments: vec![],
                            },
                            cx,
                        );
                    },
                )),
            );

        div()
            .size_full()
            .flex()
            .flex_col()
            .child(header)
            .child(body)
            .child(composer)
            .into_any_element()
    }
}

impl Render for Workspace {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        #[cfg(not(native))]
        if !self.web_connected() {
            return self.render_web_connect_screen(window, cx);
        }
        // Window title follows the active session.
        let title = match self.active_id().and_then(|id| self.store.session(id)) {
            Some(s) => format!("{} — m4code", s.display_title()),
            None => "m4code".to_string(),
        };
        if title != self.window_title {
            window.set_window_title(&title);
            self.window_title = title;
        }
        self.remember_window(window);

        // Editor mode hides both sidebars without changing the remembered layout, so leaving it brings them back.
        self.start_spin(window, cx);
        let window_w = f32::from(window.viewport_size().width);
        let narrow = window_w < 720.0;
        let left_open = self.left_reveal.step(self.store.data.layout.sidebar_visible && !self.editing(), window);
        let left_w = self.left_width(window_w);
        let sidebar_inline = (!narrow && left_open > 0.0).then(|| {
            div()
                .flex()
                .flex_none()
                .w(px((left_w + theme::PANEL_GAP) * left_open))
                .h_full()
                .overflow_hidden()
                .child(self.render_sidebar(window, cx))
                .child(div().flex_none().w(px(theme::PANEL_GAP)))
        });
        let sidebar_drawer = (narrow && self.narrow_drawer_open && !self.editing()).then(|| {
            div()
                .id("narrow-sidebar-scrim")
                .absolute()
                .inset_0()
                .flex()
                .bg(theme().window.opacity(0.65))
                .on_mouse_down(MouseButton::Left, cx.listener(|ws, _: &MouseDownEvent, _w, cx| {
                    ws.narrow_drawer_open = false;
                    cx.notify();
                }))
                .child(
                    div()
                        .id("narrow-sidebar-drawer")
                        .h_full()
                        .w(px(left_w.min((window_w - 48.0).max(240.0))))
                        .p(px(theme::PANEL_GAP))
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .child(self.render_sidebar(window, cx)),
                )
        });
        let banner = self.render_update_banner(cx);
        let topbar = self.render_topbar(window, cx);
        // Terminals that aren't on screen keep running but must not trigger window redraws on every output burst.
        let showing = if matches!(self.main, Main::Terminals) { self.active.as_ref() } else { None };
        for l in &self.live {
            let visible = showing == Some(&l.id);
            if let Some(view) = l.view.terminal() {
                view.update(cx, |v, _| {
                    v.visible = visible;
                    v.foreground = window.is_window_active();
                });
            }
        }
        let shell_owner = self.shell_owner();
        for (owner, p) in &self.shells {
            let visible = p.open && *owner == shell_owner;
            p.view.update(cx, |v, _| {
                v.visible = visible;
                v.foreground = window.is_window_active();
            });
        }
        let right = (!narrow).then(|| self.render_right(window_w, window, cx)).flatten();
        let shell = self.render_shell(window, cx);
        let editor = self.render_editor_pane(window, cx);
        let main: AnyElement = match (&self.main, self.remote_hosts.active_remote.clone()) {
            (Main::Terminals, Some(key)) => self.render_remote_session(&key, window, cx),
            (Main::Terminals, None) => self.render_session(window, cx),
            (Main::Home, _) => self.render_home(window, cx).into_any_element(),
        };
        let menu = self.render_menu(window, cx);
        let picker_dialog = self.render_picker(window, cx);
        let modal = self.render_modal(window, cx);
        let question_popover = self.render_question_popover(window, cx);
        let toast = self.render_toast(cx);
        // The top bar's own background is the gutter above the panels; only an update banner needs real space.
        let content_top = if banner.is_some() { theme::PANEL_GAP } else { 0.0 };

        div()
            .id("workspace")
            .key_context("Workspace")
            .track_focus(&self.root_focus)
            .relative()
            .size_full()
            .flex()
            .flex_col()
            .bg(theme().window)
            .text_color(theme().foreground)
            .capture_key_down(cx.listener(|ws, ev: &KeyDownEvent, window, cx| {
                let m = &ev.keystroke.modifiers;
                let plain = !m.control && !m.alt && !m.platform && !m.shift && !m.function;
                if ev.keystroke.key == "escape" && plain && ws.picker.is_some() {
                    ws.dismiss_picker(window, cx);
                    cx.stop_propagation();
                    return;
                }
                // Alt+P / Option+P toggles the Welcome model picker when on the New Session page.
                if ev.keystroke.key == "p" && m.alt && !m.control && !m.platform && !m.shift && matches!(ws.main, Main::Home) && ws.modal.is_none() {
                    if matches!(ws.picker_kind(), Some(WorkspacePicker::HomeModel { .. })) {
                        ws.dismiss_picker(window, cx);
                    } else {
                        let at = ws.home.model_anchor.below();
                        ws.open_home_model_picker(at, window, cx);
                    }
                    cx.stop_propagation();
                    return;
                }
                // Left/Right step the Welcome model picker's effort; Up, Down and Enter are its list's own.
                if plain && matches!(ws.picker_kind(), Some(WorkspacePicker::HomeModel { .. })) && matches!(ev.keystroke.key.as_str(), "left" | "right") {
                    let cur = Effort::ALL.iter().position(|e| *e == ws.home.effort).unwrap_or(1) as isize;
                    let delta = if ev.keystroke.key == "left" { -1 } else { 1 };
                    let next = (cur + delta).clamp(0, Effort::ALL.len() as isize - 1) as usize;
                    ws.act(Act::HomeSetEffort(Effort::ALL[next]), window, cx);
                    cx.stop_propagation();
                }
            }))
            .on_action(cx.listener(|ws, _: &NewSession, window, cx| {
                let cwd = ws.new_session_cwd();
                ws.act(Act::NewSession { cwd }, window, cx)
            }))
            .on_action(cx.listener(|ws, _: &ToggleShell, window, cx| ws.toggle_shell_here(window, cx)))
            .on_action(cx.listener(|ws, _: &crate::app::ReopenClosed, window, cx| {
                ws.reopen_closed(window, cx);
            }))
            .on_action(cx.listener(|ws, _: &CloseSession, window, cx| {
                if let Some(id) = ws.active.clone() {
                    ws.act(Act::CloseLive(id), window, cx)
                }
            }))
            .on_action(cx.listener(|ws, _: &NextSession, window, cx| ws.cycle(1, window, cx)))
            .on_action(cx.listener(|ws, a: &crate::app::ShowSession, window, cx| ws.show_numbered(a.0, window, cx)))
            .on_action(cx.listener(|ws, _: &PrevSession, window, cx| ws.cycle(-1, window, cx)))
            .on_action(cx.listener(|ws, _: &ToggleSidebar, _w, cx| ws.toggle_left(cx)))
            .on_action(cx.listener(|ws, _: &ToggleRight, window, cx| ws.toggle_right(window, cx)))
            .on_action(cx.listener(|ws, _: &FocusSearch, window, cx| {
                // In editor mode the search that fits is the session's files.
                if ws.editing() {
                    ws.open_picker(crate::app::picker::PickerKind::Text, window, cx);
                    return;
                }
                ws.store.data.layout.sidebar_visible = true;
                ws.search_input.update(cx, |s, cx| s.focus(window, cx));
                cx.notify();
            }))
            .on_action(cx.listener(|ws, _: &ImportProject, window, cx| ws.act(Act::ImportProject, window, cx)))
            .on_action(cx.listener(|ws, _: &OpenGithub, window, cx| {
                if ws.active_id().is_some() || ws.home_selected_project().is_some() {
                    let cwd = ws.active_cwd();
                    ws.act(Act::OpenGithub { cwd }, window, cx)
                }
            }))
            .on_action(cx.listener(|ws, _: &OpenSettings, window, cx| ws.act(Act::OpenSettings, window, cx)))
            .on_action(cx.listener(|ws, _: &OpenPalette, window, cx| ws.open_palette(window, cx)))
            .on_action(cx.listener(|ws, _: &SwapFocus, window, cx| ws.swap_focus(window, cx)))
            .on_action(cx.listener(|ws, _: &ToggleEditor, window, cx| {
                if ws.editor_owner().is_some() {
                    ws.act(Act::ToggleEditor, window, cx)
                }
            }))
            .on_mouse_move(cx.listener(|ws, ev: &gpui::MouseMoveEvent, window, cx| {
                if ws.shell_drag.is_none() && ws.right_drag.is_none() && ws.left_drag.is_none() {
                    return;
                }
                // The button was let go outside the window: stop following the pointer.
                if ev.pressed_button != Some(MouseButton::Left) {
                    ws.shell_drag = None;
                    ws.right_drag = None;
                    ws.left_drag = None;
                } else {
                    let size = window.viewport_size();
                    ws.drag_shell(f32::from(ev.position.y), f32::from(size.height));
                    ws.drag_right(f32::from(ev.position.x), f32::from(size.width));
                    ws.drag_left(f32::from(ev.position.x), f32::from(size.width));
                }
                cx.notify();
            }))
            .on_mouse_up(MouseButton::Left, cx.listener(|ws, _: &gpui::MouseUpEvent, _w, cx| {
                if ws.shell_drag.take().is_some() | ws.right_drag.take().is_some() | ws.left_drag.take().is_some() {
                    cx.notify();
                }
            }))
            .on_drop(cx.listener(|ws, paths: &gpui::ExternalPaths, window, cx| {
                let focused = ws.active.as_ref().and_then(|id| ws.live_view(id)).cloned();
                if let (Some(view), Main::Terminals) = (focused, &ws.main) {
                    // Over a session, files go to its composer or shell.
                    match view {
                        SessionView::Thread(v) => v.update(cx, |v, cx| v.attach_paths(paths.paths(), window, cx)),
                        SessionView::Terminal(v) => v.update(cx, |v, cx| v.paste_paths(paths.paths(), cx)),
                    }
                    return;
                }
                for p in paths.paths().iter().filter(|p| p.is_dir()) {
                    ws.act(Act::AddProject(p.clone()), window, cx);
                }
            }))
            .child(topbar)
            .child(
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_h_0()
                    .gap(px(theme::PANEL_GAP))
                    .px(px(theme::PANEL_GAP))
                    .pt(px(content_top))
                    .pb(px(theme::PANEL_GAP))
                    .children(banner)
                    .child(
                        div()
                            .flex()
                            .flex_1()
                            .min_h_0()
                            .children(sidebar_inline)
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .h_full()
                                    // In editor mode the terminal narrows to the left and the editor takes the rest.
                                    .map(|d| match editor.is_some() {
                                        true => d.flex_none().w(px((window_w * 0.36).clamp(380.0, 640.0))),
                                        false => d.flex_1().min_w_0(),
                                    })
                                    .child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .flex_1()
                                        .min_h_0()
                                        .w_full()
                                        .rounded(px(theme::PANEL_RADIUS))
                                        .overflow_hidden()
                                        .border_1()
                                        .border_color(theme().panel_border)
                                        .bg(theme().background)
                                        .child(main),
                                )
                                .children(shell),
                            )
                            .when_some(editor, |d, editor| d.child(div().flex_none().w(px(theme::PANEL_GAP))).child(editor))
                            .children(right),
                    ),
            )
            .children(sidebar_drawer)
            .children(menu)
            .children(modal)
            .children(self.render_palette(window, cx))
            .children(picker_dialog)
            .children(question_popover)
            .children(toast)
    }
}

