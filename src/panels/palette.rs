//! Command Palette (`Ctrl+K` / `Cmd+K`) overlay rendering.

use gpui::{AnyElement, ClickEvent, Context, InteractiveElement, KeyDownEvent, MouseButton, ParentElement, SharedString, StatefulInteractiveElement, Styled, Window, deferred, div, px, prelude::*};
use gpui_kit::{assets::IconName, component::input::Input};

use crate::app::Workspace;
use crate::panels::scale;
use crate::panels::theme::theme;
use crate::panels::ui::{badge, command, empty::empty_panel, kbd::kbd, popover};
use crate::panels::widgets::icon;

impl Workspace {
    pub(super) fn render_palette(&self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let palette = self.palette.as_ref()?;
        let body: AnyElement = if palette.filtered.is_empty() {
            empty_panel(IconName::Search, "No matching commands, sessions, or files").into_any_element()
        } else {
            let mut list = palette
                .scroll
                .wire(div().id("palette-list").max_h(px(360.0)), window)
                .flex()
                .flex_col()
                .gap(px(2.0))
                .p(px(6.0));
            for (row_ix, &item_ix) in palette.filtered.iter().enumerate() {
                let item = &palette.items[item_ix];
                let active = row_ix == palette.selected;
                list = list.child(
                    command::highlighted(command::item(SharedString::from(format!("palette-row-{row_ix}"))), active)
                        .relative()
                        .w_full()
                        .cursor_pointer()
                        .child(command::track_row(palette.rows.clone(), row_ix))
                        .on_mouse_move(cx.listener(move |ws, _, _, cx| ws.pick_palette(row_ix, cx)))
                        .on_click(cx.listener(move |ws, _: &ClickEvent, window, cx| {
                            ws.pick_palette(row_ix, cx);
                            ws.run_palette_selected(window, cx);
                        }))
                        .child(badge::badge(item.badge, badge::Variant::Outline).text_color(theme().muted_foreground))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .text_ellipsis()
                                .text_size(scale::px(12.5))
                                .text_color(theme().foreground)
                                .child(item.title.clone()),
                        )
                        .when(!item.subtitle.is_empty(), |d| {
                            d.child(
                                div()
                                    .flex_none()
                                    .max_w(px(220.0))
                                    .overflow_hidden()
                                    .whitespace_nowrap()
                                    .text_ellipsis()
                                    .text_size(scale::px(11.5))
                                    .text_color(theme().subtle_foreground)
                                    .child(item.subtitle.clone()),
                            )
                        }),
                );
            }
            list.into_any_element()
        };

        let hint = |keys: &'static str, label: &'static str| {
            div()
                .flex()
                .items_center()
                .gap(px(4.0))
                .child(kbd(keys))
                .child(div().text_size(scale::px(11.0)).text_color(theme().subtle_foreground).child(label))
        };

        let footer = div()
            .flex_none()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(12.0))
            .px(px(12.0))
            .py(px(7.0))
            .bg(theme().card_header)
            .border_t_1()
            .border_color(theme().border)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(12.0))
                    .child(hint("↑↓", "navigate"))
                    .child(hint("↵", "open")),
            )
            .child(hint("Esc", "close"));

        let box_el = popover::dialog("command-palette-dialog")
            .w(px(600.0))
            .max_w(gpui::relative(0.9))
            .overflow_hidden()
            .flex()
            .flex_col()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_key_down(cx.listener(|ws, ev: &KeyDownEvent, window, cx| match ev.keystroke.key.as_str() {
                "escape" => {
                    ws.close_palette(window, cx);
                    cx.stop_propagation();
                }
                "up" => {
                    ws.move_palette(-1, cx);
                    cx.stop_propagation();
                }
                "down" => {
                    ws.move_palette(1, cx);
                    cx.stop_propagation();
                }
                _ => {}
            }))
            .child(
                div()
                    .flex_none()
                    .p(px(10.0))
                    .border_b_1()
                    .border_color(theme().border)
                    .child(
                        Input::new(&palette.input)
                            .h(px(30.0))
                            .text_size(scale::px(13.0))
                            .prefix(div().text_color(theme().subtle_foreground).child(icon(IconName::Search, 14.0))),
                    ),
            )
            .child(body)
            .child(footer);

        Some(
            deferred(
                div()
                    .id("command-palette-backdrop")
                    .occlude()
                    .absolute()
                    .inset_0()
                    .flex()
                    .justify_center()
                    .items_start()
                    .pt(px(84.0))
                    .bg(theme().backdrop)
                    .on_mouse_down(MouseButton::Left, cx.listener(|ws, _, window, cx| ws.close_palette(window, cx)))
                    .child(box_el),
            )
            .with_priority(22)
            .into_any_element(),
        )
    }
}
