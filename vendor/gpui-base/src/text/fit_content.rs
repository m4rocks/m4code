//! Reuse measured paragraph heights inside an enclosing scroller. Only paragraphs
//! intersecting its current clip need their inline elements rebuilt for paint.

use std::{cell::RefCell, rc::Rc, sync::Arc};
use gpui::{AnyElement, App, AvailableSpace, Bounds, Element, ElementId, GlobalElementId,
    InspectorElementId, IntoElement, LayoutId, Pixels, Size, Window, size};
use super::{TextViewStyle, document::NodeRenderOptions, node::{BlockNode, NodeContext}};

#[derive(Default)]
pub(super) struct FitContentCache {
    blocks: Arc<Vec<BlockNode>>,
    style: Arc<TextViewStyle>,
    sizes: Vec<Option<(Pixels, Size<Pixels>)>>,
}

pub(super) type ParagraphCache = Rc<RefCell<FitContentCache>>;

impl FitContentCache {
    pub(super) fn clear(&mut self) {
        self.sizes.clear();
    }

    pub(super) fn prepare(&mut self, blocks: &Arc<Vec<BlockNode>>, style: &Arc<TextViewStyle>) {
        if self.style != *style {
            self.sizes.clear();
            self.style = style.clone();
        } else if !Arc::ptr_eq(&self.blocks, blocks) {
            // Streaming reparses the tail. The previous last block also gains a paragraph gap.
            let unchanged = self.blocks.iter().zip(blocks.iter())
                .take(self.blocks.len().saturating_sub(1)).take_while(|(a, b)| a == b).count();
            self.sizes.truncate(unchanged);
        }
        self.blocks = blocks.clone();
        self.sizes.resize(blocks.len(), None);
    }
}

pub(super) fn cacheable(block: &BlockNode) -> bool {
    match block {
        BlockNode::Paragraph(p) | BlockNode::Heading { children: p, .. } =>
            p.children.iter().all(|node| node.image.is_none() && node.custom.is_none()),
        _ => false,
    }
}

pub(super) struct MeasuredParagraph {
    pub blocks: Arc<Vec<BlockNode>>,
    pub options: NodeRenderOptions,
    pub context: Rc<NodeContext>,
    pub cache: ParagraphCache,
}

impl IntoElement for MeasuredParagraph {
    type Element = Self;
    fn into_element(self) -> Self { self }
}

impl Element for MeasuredParagraph {
    type RequestLayoutState = Option<AnyElement>;
    type PrepaintState = Option<AnyElement>;

    fn id(&self) -> Option<ElementId> { Some(("measured-paragraph", self.options.ix).into()) }
    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> { None }

    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, Self::RequestLayoutState) {
        let cached = self.cache.borrow().sizes[self.options.ix];
        if let Some((cached_width, cached_size)) = cached {
            let layout = window.request_measured_layout(Default::default(), move |known, available, _, _| {
                let width = known.width.or(match available.width { AvailableSpace::Definite(width) => Some(width), _ => None }).unwrap_or(cached_width);
                size(width, cached_size.height)
            });
            (layout, None)
        } else {
            // Measure new content through GPUI's normal layout tree. Creating layout nodes
            // inside a measured-layout callback would reenter its borrowed layout engine.
            let mut element = self.blocks[self.options.ix].render_block(self.options, &self.context, window, cx);
            let layout = element.request_layout(window, cx);
            (layout, Some(element))
        }
    }

    fn prepaint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, bounds: Bounds<Pixels>, current: &mut Self::RequestLayoutState, window: &mut Window, cx: &mut App) -> Self::PrepaintState {
        let visible = bounds.intersect(&window.content_mask().bounds);
        let on_screen = visible.size.width > Pixels::ZERO && visible.size.height > Pixels::ZERO;
        let width_changed = self.cache.borrow().sizes[self.options.ix].is_some_and(|(width, _)| width != bounds.size.width);
        if !on_screen && current.is_none() && !width_changed { return None; }
        let mut measured_size = bounds.size;
        let mut element = current.take().unwrap_or_else(|| {
            let mut element = self.blocks[self.options.ix].render_block(self.options, &self.context, window, cx);
            measured_size = element.layout_as_root(size(AvailableSpace::Definite(bounds.size.width), AvailableSpace::MinContent), window, cx);
            element
        });
        self.cache.borrow_mut().sizes[self.options.ix] = Some((bounds.size.width, measured_size));
        if width_changed && measured_size.height != bounds.size.height {
            // The first frame at a new width measures offscreen paragraphs too; the next
            // frame uses their exact heights, without keeping the old scroll extent.
            window.refresh();
        }
        if !on_screen { return None; }
        element.prepaint_at(bounds.origin, window, cx);
        Some(element)
    }

    fn paint(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, _: Bounds<Pixels>, _: &mut Self::RequestLayoutState, element: &mut Self::PrepaintState, window: &mut Window, cx: &mut App) {
        if let Some(element) = element { element.paint(window, cx); }
    }
}
