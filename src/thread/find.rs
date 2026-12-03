use gpui::{AppContext, ClickEvent, Context, Div, Focusable, Keystroke, ParentElement, StatefulInteractiveElement, Styled, Subscription, Window, div, prelude::FluentBuilder, px};
use gpui_kit::{assets::IconName, component::input::{Input, InputEvent, InputState}};

use super::ThreadView;
use crate::harness::thread::{Entry, ToolContent, parse_subagent_report};
use crate::panels::scale;
use crate::panels::theme::theme;
use crate::panels::ui::{button as btn, separator, tooltip::tooltip};
use crate::panels::widgets::icon;

pub(super) struct Find {
    input: gpui::Entity<InputState>,
    _subscription: Subscription,
    matches: Vec<usize>,
    selected: usize,
    query: String,
}

fn matching_rows(entries: &[Entry], query: &str) -> Vec<usize> {
    if query.is_empty() {
        return Vec::new();
    }
    let contains = |text: &str| text.to_lowercase().contains(query);
    entries.iter().enumerate().filter_map(|(row, entry)| {
        let matches = match entry {
            Entry::WorkspaceBoundary(_) => false,
            Entry::User(text) => parse_subagent_report(text).map_or_else(|| contains(text), |report| contains(report.body) || contains(report.title)),
            Entry::Agent(text) | Entry::Thought(text) | Entry::Notice { text, .. } => contains(text),
            Entry::Tool(tool) => contains(&tool.title)
                || tool.details.command.as_deref().is_some_and(contains)
                || tool.details.labeled_output().any(|(_, text)| contains(text))
                || (tool.shows_text_content() && tool.content.iter().any(|part| {
                    matches!(part, ToolContent::Text(text) if contains(text))
                })),
        };
        matches.then_some(row)
    }).collect()
}

impl ThreadView {
    pub(crate) fn can_find(&self) -> bool {
        self.review.is_none() && self.screenshot.is_none()
    }

    pub(crate) fn open_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_find() {
            return;
        }
        if self.picker.is_some() {
            self.close_picker(window, cx);
        }
        if let Some(find) = &self.find {
            find.input.update(cx, |input, cx| input.focus(window, cx));
            return;
        }
        let input = cx.new(|cx| InputState::new(window, cx).placeholder("Find in session"));
        let subscription = cx.subscribe_in(&input, window, |v: &mut Self, input, ev: &InputEvent, _, cx| {
            if matches!(ev, InputEvent::Change) {
                if let Some(find) = &mut v.find {
                    find.query = input.read(cx).value().trim().to_lowercase();
                    find.matches.clear();
                }
                v.remeasure(0);
                v.reveal_find(cx);
            }
        });
        input.update(cx, |input, cx| input.focus(window, cx));
        self.find = Some(Find { input, _subscription: subscription, matches: Vec::new(), selected: 0, query: String::new() });
        cx.notify();
    }

    pub(super) fn intercept_find(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.can_find() || self.picker.is_some() {
            return false;
        }
        let modifiers = key.modifiers;
        let focused = self.find.as_ref().is_some_and(|find| find.input.focus_handle(cx).is_focused(window));
        if key.key == "f" && modifiers.secondary() && !modifiers.shift && !modifiers.alt
            && (focused || self.composer.focus_handle(cx).is_focused(window))
        {
            self.open_find(window, cx);
            return true;
        }
        if !focused || modifiers.alt || modifiers.control || modifiers.platform {
            return false;
        }
        match key.key.as_str() {
            "escape" => self.close_find(window, cx),
            "enter" => self.step_find(modifiers.shift, cx),
            _ => return false,
        }
        true
    }

    fn close_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.find = None;
        self.remeasure(0);
        self.focus_composer(window, cx);
        cx.notify();
    }

    pub(super) fn refresh_find(&mut self, from: usize) {
        let Some(find) = &mut self.find else { return };
        let old_row = find.matches.get(find.selected).copied();
        find.matches.truncate(find.matches.partition_point(|row| *row < from));
        find.matches.extend(matching_rows(&self.thread.entries[from..], &find.query).into_iter().map(|row| from + row));
        find.selected = old_row.and_then(|row| find.matches.binary_search(&row).ok()).unwrap_or(0);
    }

    fn step_find(&mut self, previous: bool, cx: &mut Context<Self>) {
        let Some(find) = &mut self.find else { return };
        let len = find.matches.len();
        if len > 0 {
            find.selected = if previous { (find.selected + len - 1) % len } else { (find.selected + 1) % len };
            self.reveal_find(cx);
        }
    }

    fn reveal_find(&mut self, cx: &mut Context<Self>) {
        if let Some(row) = self.find.as_ref().and_then(|find| find.matches.get(find.selected).copied()) {
            self.chat_glide.cancel();
            self.list.pause_following_tail();
            self.reveal_timeline_row(row, cx);
            self.list.scroll_to(gpui::ListOffset { item_ix: self.list_row_for_entry(row), offset_in_item: px(0.0) });
        }
        cx.notify();
    }

    pub(super) fn find_query_for_row(&self, row: usize) -> Option<&str> {
        self.find.as_ref().filter(|find| find.matches.binary_search(&row).is_ok()).map(|find| find.query.as_str())
    }

    pub(super) fn render_find(&self, cx: &mut Context<Self>) -> Option<Div> {
        let find = self.find.as_ref()?;
        let count = find.matches.len();
        let has_query = !find.query.is_empty();
        let status = has_query.then(|| {
            let (text, color) = if count == 0 {
                ("No matches".to_string(), theme().subtle_foreground)
            } else {
                (format!("{} of {count}", find.selected + 1), theme().muted_foreground)
            };
            div()
                .flex_none()
                .px(px(4.0))
                .whitespace_nowrap()
                .text_size(scale::px(11.5))
                .text_color(color)
                .child(text)
        });
        let nav_button = |id: &'static str, glyph: IconName, hint: &'static str, previous: bool| {
            let button = if count == 0 {
                btn::icon_button_disabled(id, glyph)
            } else {
                btn::icon_button(id, glyph)
                    .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| v.step_find(previous, cx)))
            };
            button.accessibility_label(hint).tooltip(tooltip(hint))
        };
        let bar = div()
            .w_full()
            .max_w(px(super::render::COLUMN_MAX_W))
            .flex()
            .items_center()
            .gap(px(6.0))
            .child(
                div().flex_1().min_w_0().child(
                    Input::new(&find.input)
                        .h(px(28.0))
                        .text_size(scale::px(12.5))
                        .prefix(div().text_color(theme().subtle_foreground).child(icon(IconName::Search, 13.0))),
                ),
            )
            .when_some(status, |d, status| d.child(status))
            .child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(2.0))
                    .child(nav_button("thread-find-prev", IconName::ChevronUp, "Previous match (Shift+Enter)", true))
                    .child(nav_button("thread-find-next", IconName::ChevronDown, "Next match (Enter)", false)),
            )
            .child(separator::vertical().h(px(14.0)))
            .child(
                btn::icon_button("thread-find-close", IconName::X)
                    .accessibility_label("Close find")
                    .tooltip(tooltip("Close (Esc)"))
                    .on_click(cx.listener(|v, _: &ClickEvent, window, cx| v.close_find(window, cx))),
            );
        Some(
            div()
                .flex_none()
                .w_full()
                .flex()
                .justify_center()
                .px(px(16.0))
                .py(px(7.0))
                .bg(theme().background)
                .border_b_1()
                .border_color(theme().border)
                .child(bar),
        )
    }
    #[cfg(all(test, feature = "screenshots"))]
    pub(crate) fn screenshot_find(&mut self, query: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.open_find(window, cx);
        if let Some(find) = &mut self.find {
            let input = find.input.clone();
            find.query = query.trim().to_lowercase();
            find.matches.clear();
            input.update(cx, |input, cx| input.set_value(query.to_string(), window, cx));
        }
        self.remeasure(0);
        self.reveal_find(cx);
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_matches_structured_tool_output_and_visible_text_fallback() {
        use crate::harness::thread::{ToolCall, ToolDetails};

        let shell = Entry::Tool(ToolCall {
            details: Box::new(ToolDetails {
                command: Some("cargo test".into()),
                stderr: Some("Build FAILED".into()),
                ..Default::default()
            }),
            content: vec![ToolContent::Text("duplicate fallback".into())],
            ..Default::default()
        });
        let mcp = Entry::Tool(ToolCall {
            details: Box::new(ToolDetails {
                request: Some("needle".into()),
                response: Some("also FAILED".into()),
                ..Default::default()
            }),
            content: vec![ToolContent::Text("visible fallback".into())],
            ..Default::default()
        });
        let entries = [shell, mcp];
        assert_eq!(matching_rows(&entries, "failed"), [0, 1]);
        assert_eq!(matching_rows(&entries, "cargo test"), [0]);
        assert_eq!(matching_rows(&entries, "needle"), [1]);
        assert_eq!(matching_rows(&entries, "fallback"), [1]);
    }

    #[test]
    fn search_matches_text_and_tool_results_case_insensitively() {
        let entries = [Entry::Agent("Done".into()), Entry::User("Find DONE here".into()), Entry::Thought("Proceed".into())];
        assert_eq!(matching_rows(&entries, "done"), [0, 1]);
        assert!(matching_rows(&entries, "").is_empty());
    }
}
