//! Wasm placeholder for `TerminalView` until terminal streaming (`terminal/open`, `terminal/screen`) is wired.

use std::path::PathBuf;

use gpui::{Context, EventEmitter, FocusHandle, Focusable, IntoElement, ParentElement, Render, Styled, Window, div};

use crate::panels::theme::theme;

#[derive(Clone, Debug, Default)]
pub struct SpawnSpec {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
}

pub fn prepare_child_env() {}

pub struct Terminal;
pub struct EventReceiver;

pub mod view {
    use super::*;

    pub const SHELL_RECENT_LINES: usize = 50;

    pub fn format_shell_quote_block(output: &str) -> String {
        format!("```\n{output}\n```\n")
    }

    pub enum TerminalEvent {
        Exited(Option<i32>),
        Bell,
        OpenPath(String, Option<usize>),
    }

    pub struct TerminalView {
        focus: FocusHandle,
        pub visible: bool,
        pub foreground: bool,
        pub title: Option<String>,
    }

    impl EventEmitter<TerminalEvent> for TerminalView {}

    impl Focusable for TerminalView {
        fn focus_handle(&self, _cx: &gpui::App) -> FocusHandle {
            self.focus.clone()
        }
    }

    impl TerminalView {
        pub fn spawn(_spec: &SpawnSpec) -> (Terminal, EventReceiver) {
            (Terminal, EventReceiver)
        }

        pub fn new(_terminal: Terminal, _rx: EventReceiver, cx: &mut Context<Self>) -> Self {
            Self { focus: cx.focus_handle(), visible: false, foreground: false, title: None }
        }

        pub fn is_running(&self) -> bool { false }
        pub fn is_working(&self) -> bool { false }
        pub fn start_error(&self) -> Option<String> { None }
        pub fn tail_text(&self, _n: usize) -> String { String::new() }
        pub fn exit_code(&self) -> Option<Option<i32>> { None }
        pub fn paste_paths(&mut self, _paths: &[PathBuf], _cx: &mut Context<Self>) {}
        pub fn write_bytes(&self, _bytes: &[u8]) {}
        pub fn shutdown(&self) {}
        pub fn selection_or_recent_output(&self, _lines: usize) -> Option<String> { None }
    }

    impl Render for TerminalView {
        fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
            div()
                .size_full()
                .flex()
                .items_center()
                .justify_center()
                .bg(theme().background)
                .text_color(theme().muted_foreground)
                .child("Terminal streaming connects through a remote host.")
        }
    }
}
