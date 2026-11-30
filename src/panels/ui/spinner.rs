//! A spinner after shadcn's Spinner: Lucide's loader, turning.

use std::time::Duration;

use gpui::{Animation, AnimationExt, ElementId, IntoElement};
use gpui_kit::assets::IconName;

use crate::panels::widgets::icon;

/// The "working" icon, `size` px square.
pub fn spinner(id: impl Into<ElementId>, size: f32) -> impl IntoElement {
    let id = id.into();
    #[cfg(all(test, feature = "screenshots"))]
    let key = format!("{id:?}");
    let animated = icon(IconName::LoaderCircle, size).with_animation(id, Animation::new(Duration::from_millis(1000)).repeat(), |i, t| i.rotate(gpui::radians(t * std::f32::consts::TAU)));
    #[cfg(all(test, feature = "screenshots"))]
    {
        use gpui::{ParentElement, Styled};
        gpui::div().relative().flex_none().size(gpui::px(size)).child(animated)
            .child(gpui::canvas(move |bounds, _, _| crate::screenshots::record_spinner(key, bounds), |_, _, _, _| {})
                .absolute().top_0().left_0().size_full())
    }
    #[cfg(not(all(test, feature = "screenshots")))]
    animated
}
