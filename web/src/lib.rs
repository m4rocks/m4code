//! Thin wasm wrapper around the real `m4code` desktop UI (`m4code::shell::run_web`).

#[cfg(target_family = "wasm")]
#[wasm_bindgen::prelude::wasm_bindgen(start)]
pub fn start() {
    use std::borrow::Cow;
    gpui_kit::platform::web_init();
    m4code::shell::run_web(vec![
        Cow::Borrowed(include_bytes!("../fonts/NotoSans-Regular.ttf").as_slice()),
        Cow::Borrowed(include_bytes!("../fonts/FiraMono-Medium.ttf").as_slice()),
    ]);
}
