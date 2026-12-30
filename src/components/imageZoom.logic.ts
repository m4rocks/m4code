/** Pure math for the image viewer: zoom, pan, pinch and settle between gestures. */

export const MIN_SCALE = 1;
export const MAX_SCALE = 8;
export const RUBBER_MIN_SCALE = 0.6;
export const DOUBLE_TAP_SCALE = 2.5;
export const DISMISS_PX = 120;

export interface ViewState {
  scale: number;
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export const FIT_VIEW: ViewState = { scale: 1, x: 0, y: 0 };

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** The scale at which the image shows its natural 1:1 pixels relative to its fitted box. */
export function actualScale(natural: Size, fitted: Size): number {
  if (fitted.width <= 0 || fitted.height <= 0) return MIN_SCALE;
  if (natural.width < fitted.width || natural.height < fitted.height) return MIN_SCALE;
  return Math.max(MIN_SCALE, natural.width / fitted.width, natural.height / fitted.height);
}

/** Upper zoom bound: at least `MAX_SCALE`, or the natural 1:1 ratio for very large images. */
export function maxScaleFor(actualRatio = 1): number {
  return Math.max(MAX_SCALE, actualRatio);
}

/** Keeps the scaled image inside the container, centering it when it is smaller on an axis. */
export function clampPan(view: ViewState, container: Size, fitted: Size): ViewState {
  const scaledWidth = fitted.width * view.scale;
  const scaledHeight = fitted.height * view.scale;
  const maxX = scaledWidth <= container.width ? 0 : (scaledWidth - container.width) / 2;
  const maxY = scaledHeight <= container.height ? 0 : (scaledHeight - container.height) / 2;
  return {
    scale: view.scale,
    x: maxX === 0 ? 0 : clamp(view.x, -maxX, maxX),
    y: maxY === 0 ? 0 : clamp(view.y, -maxY, maxY),
  };
}

/** Zooms to `nextScale`, keeping the image point under `point` fixed on screen. */
export function zoomAroundPoint(
  from: ViewState,
  nextScale: number,
  point: { x: number; y: number },
  center: { x: number; y: number },
  bounds?: { container: Size; fitted: Size },
  maxScale = MAX_SCALE,
): ViewState {
  const scale = clamp(nextScale, MIN_SCALE, maxScale);
  if (scale <= MIN_SCALE) return FIT_VIEW;
  const fromScale = from.scale > 0 ? from.scale : MIN_SCALE;
  const dx = point.x - center.x;
  const dy = point.y - center.y;
  const next: ViewState = {
    scale,
    x: dx - ((dx - from.x) * scale) / fromScale,
    y: dy - ((dy - from.y) * scale) / fromScale,
  };
  return bounds ? clampPan(next, bounds.container, bounds.fitted) : next;
}

/** The live view during a two-finger pinch, anchored to the initial image point under the midpoint. */
export function pinchView(
  from: { view: ViewState; midX: number; midY: number; distance: number },
  current: { midX: number; midY: number; distance: number },
  center: { x: number; y: number },
  maxScale = MAX_SCALE,
): ViewState {
  const ratio = from.distance > 0 ? current.distance / from.distance : 1;
  const scale = clamp(from.view.scale * ratio, RUBBER_MIN_SCALE, maxScale);
  const fromScale = from.view.scale > 0 ? from.view.scale : MIN_SCALE;
  const anchorX = (from.midX - center.x - from.view.x) / fromScale;
  const anchorY = (from.midY - center.y - from.view.y) / fromScale;
  return {
    scale,
    x: current.midX - center.x - anchorX * scale,
    y: current.midY - center.y - anchorY * scale,
  };
}

/** The scale a wheel or trackpad pinch event asks for. */
export function wheelNextScale(currentScale: number, deltaY: number, ctrlKey: boolean, maxScale = MAX_SCALE): number {
  const factor = Math.exp(-deltaY * (ctrlKey ? 0.01 : 0.002));
  return clamp(currentScale * factor, MIN_SCALE, maxScale);
}

/** One keyboard or button zoom step. */
export function stepScale(currentScale: number, direction: 1 | -1, maxScale = MAX_SCALE): number {
  const factor = 1.25;
  const next = direction > 0 ? currentScale * factor : currentScale / factor;
  return clamp(next, MIN_SCALE, maxScale);
}

/** Double-tap or double-click: fit when already zoomed, otherwise zoom in around the point. */
export function toggleZoomAtPoint(
  current: ViewState,
  point: { x: number; y: number },
  center: { x: number; y: number },
  container: Size,
  fitted: Size,
  maxScale = MAX_SCALE,
): ViewState {
  if (current.scale > 1.05) return FIT_VIEW;
  return zoomAroundPoint(current, DOUBLE_TAP_SCALE, point, center, { container, fitted }, maxScale);
}

/** Ends a gesture: snaps back to fit when nearly unzoomed, otherwise clamps scale and pan. */
export function settleView(view: ViewState, container: Size, fitted: Size, maxScale = MAX_SCALE): ViewState {
  if (view.scale <= 1.01) return FIT_VIEW;
  const scale = clamp(view.scale, MIN_SCALE, maxScale);
  return clampPan({ ...view, scale }, container, fitted);
}
