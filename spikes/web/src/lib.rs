//! Spike for docs/design/remote.md, step 1: draw a fake m4code thread with the app's GPUI stack.
//! The same code runs natively (`cargo run --example native`) and in a browser (see README.md).

use gpui_kit::component::text::TextView;
use gpui_kit::component::{ActiveTheme, h_flex, v_flex};
use gpui_kit::*;

struct Message {
    from_user: bool,
    text: &'static str,
}

const THREAD: &[Message] = &[
    Message {
        from_user: true,
        text: "Why does the sidebar flicker when a session finishes?",
    },
    Message {
        from_user: false,
        text: "The sidebar rebuilds its rows on every `SessionUpdated` event.\n\n\
               - `panels/sidebar.rs` drops the cached row heights\n\
               - the list then lays out twice in one frame\n\n\
               ```rust\nfn on_session_updated(&mut self, cx: &mut Context<Self>) {\n    self.rows.clear();\n}\n```",
    },
    Message {
        from_user: true,
        text: "Keep the heights and only refresh the changed row.",
    },
];

pub struct ThreadSpike;

impl Render for ThreadSpike {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        v_flex()
            .id("thread")
            .size_full()
            .overflow_y_scroll()
            .gap_3()
            .p_4()
            .bg(theme.background)
            .text_color(theme.foreground)
            .child(
                h_flex().justify_between().child("m4code web spike").child(
                    div()
                        .text_color(theme.muted_foreground)
                        .child("fake host · offline"),
                ),
            )
            .children(THREAD.iter().enumerate().map(|(index, message)| {
                let bubble = div()
                    .p_3()
                    .rounded_md()
                    .border_1()
                    .border_color(theme.border);
                if message.from_user {
                    bubble.bg(theme.secondary).child(message.text)
                } else {
                    bubble.child(TextView::markdown(("message", index), message.text))
                }
            }))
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

/// Boots GPUI, gpui-kit and one window with the fake thread. Both entry points call this.
pub fn run() {
    application().run(|cx: &mut App| {
        gpui_kit::init(cx);
        #[cfg(target_family = "wasm")]
        load_fonts(cx);
        gpui_kit::open_window(WindowOptions::default(), cx, |_, cx| {
            cx.new(|_| ThreadSpike)
        })
        .expect("open the spike window");
        cx.activate(true);
    });
}

#[cfg(target_family = "wasm")]
#[wasm_bindgen::prelude::wasm_bindgen(start)]
pub fn start() {
    gpui_kit::platform::web_init();
    run();
}
