//! Repeatable CPU frame profile of the real conversation and review views.
//! Run with `cargo test --locked profile_long_views -- --ignored --nocapture`.

use super::{ThreadView, tests::test_start};
use crate::harness::{Harness, thread::{Entry, ToolCall}};
use gpui::{FollowMode, ListOffset, px};
use std::time::Instant;

const ANSWER_PARAGRAPH: &str = "A paragraph with **emphasis**, `inline_code` and a [link](https://example.com), long enough to wrap across the chat column during layout.\n\n";

struct MarkdownFixture {
    state: gpui::Entity<gpui_kit::component::text::TextViewState>,
    width: gpui::Pixels,
    reference: bool,
    scroll: gpui::ScrollHandle,
}

impl gpui::Render for MarkdownFixture {
    fn render(&mut self, _: &mut gpui::Window, _: &mut gpui::Context<Self>) -> impl gpui::IntoElement {
        use gpui::{InteractiveElement, IntoElement, ParentElement, StatefulInteractiveElement, Styled};
        let text = gpui_kit::component::text::TextView::new(&self.state)
            .selection_format(gpui_kit::component::text::SelectionFormat::Source);
        // A very large line cap keeps the full-layout path as a geometry reference.
        let text = if self.reference { text.max_lines(100_000) } else { text };
        gpui::div().size_full().child(gpui::div().id("markdown-viewport").w(self.width).h(px(400.0))
            .overflow_y_scroll().track_scroll(&self.scroll).child(text)).into_any_element()
    }
}

#[gpui::test]
fn long_markdown_keeps_exact_heights_after_reflow_replacement_and_append(cx: &mut gpui::TestAppContext) {
    use gpui::AppContext;
    use gpui_kit::component::text::{SelectionFormat, TextViewState};
    cx.update(gpui_kit::init);
    let source = (0..100).map(|i| format!("Paragraph {i} with **bold** and `code`, and enough words to wrap when the viewport gets narrower.\n\n")).collect::<String>();
    let (view, cx) = cx.add_window_view(|_, cx| MarkdownFixture {
        state: cx.new(|cx| TextViewState::markdown(&source, cx).selection_format(SelectionFormat::Source)),
        width: px(600.0), reference: false, scroll: gpui::ScrollHandle::new(),
    });
    let state = view.read_with(cx, |v, _| v.state.clone());
    cx.run_until_parked();
    let replaced = source.replace("enough words", &"many more words ".repeat(12));
    for (width, replacement) in [(600.0, None), (280.0, None), (280.0, Some(replaced.clone()))] {
        view.update(cx, |v, _| { v.width = px(width); v.reference = false; });
        if let Some(text) = replacement { state.update(cx, |v, cx| v.set_text(&text, cx)); }
        cx.run_until_parked();
        for _ in 0..2 { cx.update(|window, app| { window.refresh(); window.draw(app).clear(app); }); }
        let cached = state.read_with(cx, |v, _| v.bounds().size.height);
        // A second frame exercises retained sizes rather than first-layout measurement.
        view.update(cx, |v, _| v.reference = true);
        cx.update(|window, app| { window.refresh(); window.draw(app).clear(app); });
        let reference = state.read_with(cx, |v, _| v.bounds().size.height);
        assert!((cached - reference).abs() < px(1.0), "cached height {cached:?} differs from full layout {reference:?} at width {width}");
    }
    state.update(cx, |v, cx| v.push_str("Appended tail.\n\n", cx));
    cx.run_until_parked();
    view.update(cx, |v, _| v.reference = false);
    cx.update(|window, app| { window.refresh(); window.draw(app).clear(app); });
    let cached = state.read_with(cx, |v, _| v.bounds().size.height);
    view.update(cx, |v, _| v.reference = true);
    cx.update(|window, app| { window.refresh(); window.draw(app).clear(app); });
    assert!((cached - state.read_with(cx, |v, _| v.bounds().size.height)).abs() < px(1.0));
    view.update(cx, |v, _| { v.reference = false; v.scroll.set_offset(gpui::point(px(0.0), -cached)); });
    cx.update(|window, app| { window.refresh(); window.draw(app).clear(app); });
    assert!(!state.read_with(cx, |v, _| v.painted_text_bounds()).is_empty(), "the tail paints after a large scroll jump");
    state.update(cx, |v, cx| v.select_all(cx));
    assert_eq!(state.read_with(cx, |v, _| v.selected_text()), format!("{replaced}Appended tail.\n\n"));
}

impl ThreadView {
    pub(crate) fn fixture_answer(&mut self, count: usize, cx: &mut gpui::Context<Self>) {
        self.review = None;
        self.thread.entries = vec![Entry::Agent(ANSWER_PARAGRAPH.repeat(count))];
        self.remeasure(0);
        self.sync_markdown(0, cx);
        self.list.set_follow_mode(FollowMode::Normal);
        self.list.scroll_to(ListOffset { item_ix: 0, offset_in_item: px(0.0) });
        cx.notify();
    }

    pub(crate) fn fixture_tools(&mut self, count: usize, cx: &mut gpui::Context<Self>) {
        self.review = None;
        self.thread.entries = vec![Entry::User("Review the workspace".into())];
        self.thread.entries.extend((0..count).map(|i| Entry::Tool(ToolCall {
            id: format!("tool-{i}"), kind: "read".into(), title: format!("Read file {i}"), ..Default::default()
        })));
        self.thread.entries.push(Entry::Agent("Review complete.".into()));
        self.remeasure(0);
        self.list.set_follow_mode(FollowMode::Normal);
        self.list.scroll_to(ListOffset { item_ix: 0, offset_in_item: px(0.0) });
        cx.notify();
    }
}

#[gpui::test]
fn collapsed_runs_skip_hidden_steps_and_preserve_navigation(cx: &mut gpui::TestAppContext) {
    let _dirs = crate::datadir::use_throwaway_folders();
    cx.update(gpui_kit::init);
    let dir = tempfile::tempdir().unwrap();
    let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new(test_start(dir.path().into(), Harness::Claude), window, cx));
    view.update(cx, |v, cx| v.fixture_tools(5000, cx));
    super::render::ENTRY_RENDERS.with(|count| count.set(0));
    cx.update(|window, app| { window.refresh(); window.draw(app).clear(app); });
    assert!(super::render::ENTRY_RENDERS.with(|count| count.get()) < 10, "hidden steps must not be laid out");
    view.update(cx, |v, cx| {
        assert_eq!(v.visible_rows, [0, 1, 5001]);
        assert_eq!(v.user_rows, [0]);
        assert_eq!(v.list.item_count(), 4, "three visible entries and the turn status");
        v.reveal_step("tool-3500", cx);
        assert_eq!(v.visible_rows[v.list_row_for_entry(3501)], 3501);
    });
    cx.update(|window, app| { window.refresh(); window.draw(app).clear(app); });
    view.update(cx, |v, cx| {
        assert!(v.list.bounds_for_item(v.list_row_for_entry(3501)).is_some(), "revealed tool is in the viewport");
        v.expanded_tools.remove("run:1");
        v.remeasure(1);
        assert_eq!(v.visible_rows, [0, 1, 5001]);
        assert_eq!(v.list.logical_scroll_top().item_ix, 1, "collapsing anchors to the run header");
        v.thread.entries.push(Entry::User("Follow up".into()));
        v.remeasure(5002);
        v.jump_to_turn(5002, cx);
        assert_eq!(v.user_rows, [0, 5002], "footer ordinals stay in sync with appended user turns");
        assert_eq!(v.list.logical_scroll_top().item_ix, 3, "turn navigation translates entry indices");
        v.detail = true;
        v.remeasure(0);
        assert_eq!(v.list.item_count(), 5004, "detail mode exposes every step and the status");
        v.detail = false;
        v.thread.entries.truncate(2);
        v.remeasure(0);
        assert_eq!(v.visible_rows, [0, 1]);
        assert_eq!(v.list.item_count(), 3, "truncating history retains the status");
    });
}

#[gpui::test]
#[ignore = "CPU rendering profile; run explicitly with --ignored --nocapture"]
fn profile_long_views(cx: &mut gpui::TestAppContext) {
    let _dirs = crate::datadir::use_throwaway_folders();
    cx.update(gpui_kit::init);
    let dir = tempfile::tempdir().unwrap();
    let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new(test_start(dir.path().into(), Harness::Claude), window, cx));
    let mut max_rendered = 0;
    cx.run_until_parked();
    for (name, count) in [("tools", 100), ("tools", 5000), ("review", 100), ("review", 100_000), ("messages", 100), ("messages", 5000), ("answer", 100), ("answer", 1000)] {
        view.update(cx, |v, cx| {
            v.review = None;
            v.thread.entries.clear();
            if name == "review" {
                v.fixture_review(count, cx);
            } else if name == "tools" {
                v.fixture_tools(count, cx);
            } else if name == "answer" {
                v.fixture_answer(count, cx);
            } else {
                v.thread.entries = (0..count).flat_map(|i| [Entry::User(format!("Review step {i}")), Entry::Agent("The change is ready for review.".into())]).collect();
                v.remeasure(0);
                v.list.set_follow_mode(FollowMode::Normal);
                v.list.scroll_to(ListOffset { item_ix: v.visible_rows.len().saturating_sub(4), offset_in_item: px(0.0) });
            }
            cx.notify();
        });
        for _ in 0..4 {
            cx.update(|window, app| { window.refresh(); window.draw(app).clear(app); });
            cx.run_until_parked();
        }
        if name == "answer" {
            view.read_with(cx, |v, app| {
                let Entry::Agent(text) = &v.thread.entries[0] else { panic!("answer fixture") };
                assert_eq!(v.markdown[&0].read(app).rendered_text().source(), text, "profile the parsed answer");
            });
        }
        super::render::ENTRY_RENDERS.with(|count| count.set(0));
        let mut frames = Vec::new();
        for _ in 0..30 {
            let started = Instant::now();
            cx.update(|window, app| { window.refresh(); window.draw(app).clear(app); });
            frames.push(started.elapsed().as_secs_f64() * 1000.0);
        }
        frames.sort_by(f64::total_cmp);
        let rendered = super::render::ENTRY_RENDERS.with(|count| count.get()) / frames.len();
        eprintln!("PROFILE {name} {count}: p50={:.3}ms p95={:.3}ms entry_renders/frame={rendered}", frames[15], frames[28]);
        if name == "tools" {
            max_rendered = max_rendered.max(rendered);
        } else {
            let mut frames = Vec::new();
            for _ in 0..30 {
                let started = Instant::now();
                cx.simulate_event(gpui::ScrollWheelEvent {
                    position: gpui::point(px(180.0), px(140.0)),
                    delta: gpui::ScrollDelta::Pixels(gpui::point(px(0.0), px(-24.0))),
                    ..Default::default()
                });
                cx.update(|window, app| { window.refresh(); window.draw(app).clear(app); });
                frames.push(started.elapsed().as_secs_f64() * 1000.0);
            }
            frames.sort_by(f64::total_cmp);
            eprintln!("PROFILE scroll {name} {count}: p50={:.3}ms p95={:.3}ms", frames[15], frames[28]);
        }
    }
    assert!(max_rendered < 100, "collapsed tool runs must not render their hidden entries each frame: {max_rendered}");
}
