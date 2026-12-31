import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/ui/context-menu";
import { Copy, Download, Maximize2, Scan, ZoomIn, ZoomOut } from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { toast } from "sonner";

import { copyImageToClipboard, downloadImage } from "@/lib/copyImage";
import { cn } from "@/lib/utils";

import {
  DISMISS_PX,
  FIT_VIEW,
  actualScale,
  clampPan,
  maxScaleFor,
  pinchView,
  settleView,
  stepScale,
  toggleZoomAtPoint,
  wheelNextScale,
  zoomAroundPoint,
  type Size,
  type ViewState,
} from "./imageZoom.logic";

export interface ImageCanvasHandle {
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoom: () => void;
  zoomActual: () => void;
  getScale: () => number;
}

export interface ImageCanvasProps {
  src: string;
  alt: string;
  filename?: string;
  pullToDismiss?: boolean;
  onDismiss?: () => void;
  onBackdropClick?: () => void;
  backdropRef?: RefObject<HTMLDivElement | null>;
  onScaleChange?: (scale: number, actualRatio: number) => void;
  onLoadDimensions?: (width: number, height: number) => void;
  onError?: () => void;
  checkerboard?: boolean;
  className?: string;
  canvasRef?: Ref<ImageCanvasHandle>;
}

interface Point {
  x: number;
  y: number;
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface ReadyLayout {
  src: string;
  natural: Size;
  container: Size;
  fitted: Size;
}

interface PointerPoint extends Point {
  type: string;
}

interface Gesture {
  view: ViewState;
  x: number;
  y: number;
  distance: number;
  rect: Rect;
  moved: boolean;
  pointerType: string;
  startedAt: number;
  startedOnImage: boolean;
}

const CHECKERBOARD_STYLE: CSSProperties = {
  backgroundImage:
    "repeating-conic-gradient(color-mix(in oklab, var(--foreground) 6%, transparent) 0% 25%, transparent 0% 50%)",
  backgroundSize: "16px 16px",
};

const TRANSITION_CLASSES = ["transition-transform", "duration-200", "ease-out"];

function fitImage(natural: Size, container: Size): Size {
  if (natural.width <= 0 || natural.height <= 0) return natural;
  if (container.width <= 0 || container.height <= 0) return natural;
  const scale = Math.min(1, container.width / natural.width, container.height / natural.height);
  return { width: natural.width * scale, height: natural.height * scale };
}

interface Padding {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Padding per element, read once: a resize stream must not restyle the page to learn the same padding again. */
const paddingCache = new WeakMap<HTMLElement, Padding>();

function paddingOf(element: HTMLElement): Padding {
  let padding = paddingCache.get(element);
  if (padding === undefined) {
    const style = window.getComputedStyle(element);
    padding = {
      left: Number.parseFloat(style.paddingLeft) || 0,
      right: Number.parseFloat(style.paddingRight) || 0,
      top: Number.parseFloat(style.paddingTop) || 0,
      bottom: Number.parseFloat(style.paddingBottom) || 0,
    };
    paddingCache.set(element, padding);
  }
  return padding;
}

function contentSizeOf(element: HTMLElement, rect: Rect): Size {
  const padding = paddingOf(element);
  return {
    width: Math.max(0, rect.width - padding.left - padding.right),
    height: Math.max(0, rect.height - padding.top - padding.bottom),
  };
}

function centerOf(rect: Rect): Point {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function sameView(a: ViewState, b: ViewState): boolean {
  return a.scale === b.scale && a.x === b.x && a.y === b.y;
}

/** The backdrop lives in the caller, so opacity is written straight to it while a finger pulls the image down. */
function setBackdropOpacity(element: HTMLElement | null | undefined, opacity: string): void {
  if (element) element.style.opacity = opacity;
}

/**
 * The shared interactive image surface: live pointer pan/pinch/pull, wheel and trackpad zoom, double-tap/click zoom,
 * and the right-click/long-press menu. Gestures write straight to the image's transform so nothing re-renders while
 * a finger or the wheel is moving.
 */
export function ImageCanvas({
  src,
  alt,
  filename,
  pullToDismiss = false,
  onDismiss,
  onBackdropClick,
  backdropRef,
  onScaleChange,
  onLoadDimensions,
  onError,
  checkerboard = false,
  className,
  canvasRef,
}: ImageCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const setContainerNode = useCallback((node: HTMLDivElement | null) => {
    containerRef.current = node;
    setContainerEl(node);
  }, []);
  const imgRef = useRef<HTMLImageElement>(null);
  const viewRef = useRef<ViewState>(FIT_VIEW);
  const layoutRef = useRef<ReadyLayout | null>(null);
  const naturalRef = useRef<Size | null>(null);
  const pointersRef = useRef(new Map<number, PointerPoint>());
  const gestureRef = useRef<Gesture | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const lastTouchDoubleTapRef = useRef<number | null>(null);
  const lastPointerTypeRef = useRef<string | null>(null);
  const suppressClickRef = useRef(false);
  const pinchedRef = useRef(false);
  const lastZoomedRef = useRef(false);
  const wheelTimerRef = useRef<number | null>(null);
  const animatingTimerRef = useRef<number | null>(null);
  /** Whether a settle animation is running, for `will-change` below. */
  const animatingRef = useRef(false);
  /** Whether a wheel-zoom burst is still arriving, for `will-change` below. */
  const wheelActiveRef = useRef(false);
  /** The container's last measured rect, so wheel zoom need not read layout on every event. */
  const rectCacheRef = useRef<Rect | null>(null);
  const measureFrameRef = useRef<number | null>(null);
  const pendingMeasureRef = useRef<Size | null>(null);

  /** Remembers a freshly read container rect (and its size where only the size is new). */
  const cacheRect = useCallback((rect: Rect) => {
    rectCacheRef.current = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }, []);

  const [layout, setLayout] = useState<ReadyLayout | null>(null);
  const ready = layout !== null && layout.src === src ? layout : null;

  if (layout !== null && layout.src !== src) {
    setLayout(null);
  }

  const latestRef = useRef({
    src,
    alt,
    filename,
    pullToDismiss,
    onDismiss,
    onBackdropClick,
    backdropRef,
    onScaleChange,
    onLoadDimensions,
    onError,
  });

  // Keep callbacks fresh for listeners that outlive a render (the wheel listener and imperative handle).
  useLayoutEffect(() => {
    latestRef.current = {
      src,
      alt,
      filename,
      pullToDismiss,
      onDismiss,
      onBackdropClick,
      backdropRef,
      onScaleChange,
      onLoadDimensions,
      onError,
    };
  });

  /** `will-change-transform` only while a finger, the wheel or a settle animation is moving the image. */
  const syncWillChange = useCallback(() => {
    const img = imgRef.current;
    if (!img) return;
    img.classList.toggle(
      "will-change-transform",
      pointersRef.current.size > 0 || animatingRef.current || wheelActiveRef.current,
    );
  }, []);

  const setAnimating = useCallback(
    (animate: boolean) => {
      if (animatingTimerRef.current !== null) {
        window.clearTimeout(animatingTimerRef.current);
        animatingTimerRef.current = null;
      }
      animatingRef.current = animate;
      const img = imgRef.current;
      if (img) {
        for (const name of TRANSITION_CLASSES) img.classList.toggle(name, animate);
      }
      syncWillChange();
      if (animate) {
        // The transition's duration; once it has settled, stop keeping a compositing layer alive for nothing.
        animatingTimerRef.current = window.setTimeout(() => {
          animatingTimerRef.current = null;
          animatingRef.current = false;
          const current = imgRef.current;
          if (current) {
            for (const name of TRANSITION_CLASSES) current.classList.remove(name);
          }
          syncWillChange();
        }, 220);
      }
    },
    [syncWillChange],
  );

  const updateCursor = useCallback((zoomed: boolean, grabbing = false) => {
    const container = containerRef.current;
    if (!container) return;
    container.style.cursor = grabbing ? "grabbing" : zoomed ? "grab" : "default";
  }, []);

  const applyView = useCallback(
    (view: ViewState, animate: boolean) => {
      viewRef.current = view;
      const img = imgRef.current;
      if (!img) return;
      setAnimating(animate);
      img.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`;
    },
    [setAnimating],
  );

  const emitScale = useCallback(() => {
    const layout = layoutRef.current;
    const view = viewRef.current;
    const actual = layout ? actualScale(layout.natural, layout.fitted) : 1;
    latestRef.current.onScaleChange?.(view.scale, actual);
  }, []);

  const notifySettled = useCallback(() => {
    const zoomed = viewRef.current.scale > 1.01;
    lastZoomedRef.current = zoomed;
    updateCursor(zoomed);
    emitScale();
  }, [emitScale, updateCursor]);

  const checkZoomCrossing = useCallback(
    (view: ViewState) => {
      const zoomed = view.scale > 1.01;
      if (zoomed === lastZoomedRef.current) return;
      lastZoomedRef.current = zoomed;
      updateCursor(zoomed);
      emitScale();
    },
    [emitScale, updateCursor],
  );

  const revealBackdrop = useCallback(() => {
    setBackdropOpacity(latestRef.current.backdropRef?.current, "1");
  }, []);

  const settleTo = useCallback(
    (next: ViewState, animate: boolean) => {
      const current = viewRef.current;
      const changed = !sameView(current, next);
      applyView(next, animate && changed);
      revealBackdrop();
      notifySettled();
    },
    [applyView, notifySettled, revealBackdrop],
  );

  const maxScaleOf = (currentLayout: ReadyLayout | null): number =>
    currentLayout ? maxScaleFor(actualScale(currentLayout.natural, currentLayout.fitted)) : maxScaleFor(1);

  const settleCurrent = useCallback(
    (animate: boolean) => {
      const layout = layoutRef.current;
      const next = layout
        ? settleView(viewRef.current, layout.container, layout.fitted, maxScaleOf(layout))
        : FIT_VIEW;
      settleTo(next, animate);
    },
    [settleTo],
  );

  const toggleAt = useCallback(
    (point: Point, rect: Rect) => {
      const layout = layoutRef.current;
      if (!layout) return;
      const next = toggleZoomAtPoint(
        viewRef.current,
        point,
        centerOf(rect),
        layout.container,
        layout.fitted,
        maxScaleOf(layout),
      );
      settleTo(next, true);
    },
    [settleTo],
  );

  const zoomStep = useCallback(
    (direction: 1 | -1) => {
      const layout = layoutRef.current;
      const current = viewRef.current;
      const limit = maxScaleOf(layout);
      if (!layout) {
        settleTo({ ...current, scale: stepScale(current.scale, direction, limit) }, true);
        return;
      }
      const rect = containerRef.current?.getBoundingClientRect();
      const center = rect ? centerOf(rect) : { x: 0, y: 0 };
      const next = zoomAroundPoint(
        current,
        stepScale(current.scale, direction, limit),
        center,
        center,
        { container: layout.container, fitted: layout.fitted },
        limit,
      );
      settleTo(next, true);
    },
    [settleTo],
  );

  const resetZoom = useCallback(() => {
    settleTo(FIT_VIEW, true);
  }, [settleTo]);

  const zoomActual = useCallback(() => {
    const layout = layoutRef.current;
    if (!layout) return;
    const target = actualScale(layout.natural, layout.fitted);
    if (target <= 1.01) {
      settleTo(FIT_VIEW, true);
      return;
    }
    const limit = maxScaleFor(target);
    const rect = containerRef.current?.getBoundingClientRect();
    const center = rect ? centerOf(rect) : { x: 0, y: 0 };
    const next = settleView(
      zoomAroundPoint(
        viewRef.current,
        target,
        center,
        center,
        { container: layout.container, fitted: layout.fitted },
        limit,
      ),
      layout.container,
      layout.fitted,
      limit,
    );
    settleTo(next, true);
  }, [settleTo]);

  useImperativeHandle(canvasRef, () => ({
    zoomIn: () => zoomStep(1),
    zoomOut: () => zoomStep(-1),
    resetZoom,
    zoomActual,
    getScale: () => viewRef.current.scale,
  }));

  const measure = useCallback(
    (borderSize?: Size) => {
      const containerEl = containerRef.current;
      const natural = naturalRef.current;
      if (!containerEl || !natural) return;
      let container: Size;
      if (borderSize !== undefined) {
        container = borderSize;
        const cached = rectCacheRef.current;
        if (cached !== null) rectCacheRef.current = { ...cached, width: container.width, height: container.height };
      } else {
        const rect = containerEl.getBoundingClientRect();
        cacheRect(rect);
        container = { width: rect.width, height: rect.height };
      }
      const padding = paddingOf(containerEl);
      const fitted = fitImage(natural, {
        width: Math.max(0, container.width - padding.left - padding.right),
        height: Math.max(0, container.height - padding.top - padding.bottom),
      });
      const srcNow = latestRef.current.src;
      const current = layoutRef.current;
      // A resize that lands on the size already laid out changes nothing: no state, no transform, no callback.
      if (
        current !== null &&
        current.src === srcNow &&
        current.natural.width === natural.width &&
        current.natural.height === natural.height &&
        current.container.width === container.width &&
        current.container.height === container.height &&
        current.fitted.width === fitted.width &&
        current.fitted.height === fitted.height
      ) {
        return;
      }
      const nextLayout: ReadyLayout = { src: srcNow, natural, container, fitted };
      layoutRef.current = nextLayout;
      setLayout(nextLayout);
      const next = settleView(viewRef.current, container, fitted, maxScaleOf(nextLayout));
      applyView(next, false);
      lastZoomedRef.current = next.scale > 1.01;
      updateCursor(lastZoomedRef.current);
      emitScale();
    },
    [applyView, cacheRect, emitScale, updateCursor],
  );

  /** Coalesces a stream of resizes into one measure per frame, with the latest size. */
  const scheduleMeasure = useCallback(
    (borderSize?: Size) => {
      if (borderSize !== undefined) pendingMeasureRef.current = borderSize;
      if (measureFrameRef.current !== null) return;
      measureFrameRef.current = requestAnimationFrame(() => {
        measureFrameRef.current = null;
        const pending = pendingMeasureRef.current;
        pendingMeasureRef.current = null;
        measure(pending ?? undefined);
      });
    },
    [measure],
  );

  useEffect(
    () => () => {
      if (measureFrameRef.current !== null) cancelAnimationFrame(measureFrameRef.current);
      if (animatingTimerRef.current !== null) window.clearTimeout(animatingTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (!containerEl) return;
    // A new element or a new padding class re-reads the padding once; resizes themselves never do.
    paddingCache.delete(containerEl);
    if (typeof ResizeObserver === "undefined") {
      const onResize = () => scheduleMeasure();
      window.addEventListener("resize", onResize);
      return () => window.removeEventListener("resize", onResize);
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry === undefined) return;
      const padding = paddingOf(containerEl);
      // contentRect is the content box; the border size the layout works in is that plus the cached padding.
      const border = {
        width: entry.contentRect.width + padding.left + padding.right,
        height: entry.contentRect.height + padding.top + padding.bottom,
      };
      const cached = rectCacheRef.current;
      if (cached !== null) rectCacheRef.current = { ...cached, width: border.width, height: border.height };
      scheduleMeasure(border);
    });
    observer.observe(containerEl);
    return () => observer.disconnect();
  }, [containerEl, className, scheduleMeasure]);

  useEffect(() => {
    if (!containerEl) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      setAnimating(false);
      const currentLayout = layoutRef.current;
      if (!currentLayout) return;
      wheelActiveRef.current = true;
      syncWillChange();
      const limit = maxScaleOf(currentLayout);
      // Read the rect once at the start of each burst, so a pane moved since the last burst zooms around its new
      // center; events within the burst reuse the measured rect instead of reading layout on every wheel event.
      const burstStart = wheelTimerRef.current === null;
      const rect = burstStart ? containerEl.getBoundingClientRect() : (rectCacheRef.current ?? containerEl.getBoundingClientRect());
      if (burstStart) cacheRect(rect);
      const center = centerOf(rect);
      const current = viewRef.current;
      const nextScale = wheelNextScale(current.scale, event.deltaY, event.ctrlKey, limit);
      const next = zoomAroundPoint(
        current,
        nextScale,
        { x: event.clientX, y: event.clientY },
        center,
        { container: currentLayout.container, fitted: currentLayout.fitted },
        limit,
      );
      applyView(next, false);
      checkZoomCrossing(next);
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = window.setTimeout(() => {
        wheelTimerRef.current = null;
        wheelActiveRef.current = false;
        syncWillChange();
        notifySettled();
      }, 120);
    };
    containerEl.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      containerEl.removeEventListener("wheel", onWheel);
      if (wheelTimerRef.current !== null) {
        window.clearTimeout(wheelTimerRef.current);
        wheelTimerRef.current = null;
      }
      wheelActiveRef.current = false;
    };
  }, [containerEl, applyView, cacheRect, checkZoomCrossing, notifySettled, setAnimating, syncWillChange]);

  // A different image starts fresh: fit, no leftover pointers, and the backdrop fully visible again.
  useLayoutEffect(() => {
    viewRef.current = FIT_VIEW;
    layoutRef.current = null;
    naturalRef.current = null;
    pointersRef.current.clear();
    gestureRef.current = null;
    lastTapRef.current = null;
    lastTouchDoubleTapRef.current = null;
    lastPointerTypeRef.current = null;
    suppressClickRef.current = false;
    pinchedRef.current = false;
    lastZoomedRef.current = false;
    if (wheelTimerRef.current !== null) {
      window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = null;
    }
    wheelActiveRef.current = false;
    setAnimating(false);
    const img = imgRef.current;
    if (img) img.style.transform = "translate3d(0px, 0px, 0) scale(1)";
    setBackdropOpacity(latestRef.current.backdropRef?.current, "1");
    updateCursor(false);
    latestRef.current.onScaleChange?.(1, 1);
  }, [src, setAnimating, updateCursor]);

  const fingers = () => [...pointersRef.current.values()];

  const beginGesture = (rect: Rect, pointerType: string, startedOnImage: boolean) => {
    const [a, b] = fingers();
    if (!a) {
      gestureRef.current = null;
      return;
    }
    const mid = b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : { x: a.x, y: a.y };
    gestureRef.current = {
      view: viewRef.current,
      x: mid.x,
      y: mid.y,
      distance: b ? Math.hypot(a.x - b.x, a.y - b.y) : 0,
      rect,
      moved: false,
      pointerType,
      startedAt: performance.now(),
      startedOnImage,
    };
  };

  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const img = event.currentTarget;
    const natural: Size = {
      width: img.naturalWidth || img.clientWidth || 1,
      height: img.naturalHeight || img.clientHeight || 1,
    };
    const containerEl = containerRef.current;
    const rect = containerEl?.getBoundingClientRect();
    if (rect) cacheRect(rect);
    const container = { width: rect?.width ?? 0, height: rect?.height ?? 0 };
    const fitted = fitImage(natural, containerEl && rect ? contentSizeOf(containerEl, rect) : container);
    const nextLayout: ReadyLayout = { src, natural, container, fitted };
    naturalRef.current = natural;
    layoutRef.current = nextLayout;
    setLayout(nextLayout);
    viewRef.current = FIT_VIEW;
    lastZoomedRef.current = false;
    setAnimating(false);
    if (imgRef.current) imgRef.current.style.transform = "translate3d(0px, 0px, 0) scale(1)";
    setBackdropOpacity(backdropRef?.current, "1");
    updateCursor(false);
    onLoadDimensions?.(Math.round(natural.width), Math.round(natural.height));
    onScaleChange?.(1, actualScale(natural, fitted));
  };

  const copyImage = () => {
    void copyImageToClipboard(src).then((ok) => {
      if (ok) toast.success("Image copied");
      else toast.error("Couldn't copy image");
    });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const container = containerRef.current;
    if (!container) return;
    const wasEmpty = pointersRef.current.size === 0;
    if (wasEmpty) {
      suppressClickRef.current = false;
      pinchedRef.current = false;
      lastPointerTypeRef.current = event.pointerType;
    }
    setAnimating(false);
    const rect = container.getBoundingClientRect();
    cacheRect(rect);
    pointersRef.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
      type: event.pointerType,
    });
    syncWillChange();
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic pointers have nothing to capture.
    }
    const startedOnImage = event.target === imgRef.current;
    if (pointersRef.current.size > 1) {
      suppressClickRef.current = true;
      pinchedRef.current = true;
    }
    beginGesture(rect, event.pointerType, startedOnImage);
    if (viewRef.current.scale > 1.01) updateCursor(true, true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pointers = pointersRef.current;
    const existing = pointers.get(event.pointerId);
    if (!existing) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: existing.type });
    const gesture = gestureRef.current;
    const points = fingers();
    if (!gesture || points.length === 0) return;
    const layout = layoutRef.current;

    if (points.length >= 2) {
      const [a, b] = points;
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      if (Math.hypot(midX - gesture.x, midY - gesture.y) > 6 || Math.abs(distance - gesture.distance) > 6) {
        gesture.moved = true;
        suppressClickRef.current = true;
      }
      if (!layout) return;
      const next = pinchView(
        { view: gesture.view, midX: gesture.x, midY: gesture.y, distance: gesture.distance },
        { midX, midY, distance },
        centerOf(gesture.rect),
        maxScaleOf(layout),
      );
      applyView(next, false);
      checkZoomCrossing(next);
      return;
    }

    const point = points[0]!;
    const dx = point.x - gesture.x;
    const dy = point.y - gesture.y;
    if (Math.hypot(dx, dy) > 6) {
      gesture.moved = true;
      suppressClickRef.current = true;
    }
    if (gesture.view.scale > 1.01) {
      if (!layout) return;
      const next = clampPan(
        { ...gesture.view, x: gesture.view.x + dx, y: gesture.view.y + dy },
        layout.container,
        layout.fitted,
      );
      applyView(next, false);
      checkZoomCrossing(next);
      return;
    }
    if (pullToDismiss && gesture.pointerType !== "mouse" && gesture.view.scale <= 1.01) {
      const y = Math.max(0, dy);
      const next: ViewState = { scale: 1, x: 0, y };
      applyView(next, false);
      setBackdropOpacity(backdropRef?.current, String(1 - Math.min(y / (DISMISS_PX * 3), 0.75)));
    }
  };

  const releasePointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // Already released or synthetic.
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pointers = pointersRef.current;
    if (!pointers.has(event.pointerId)) return;
    const hadMultiple = pointers.size > 1;
    pointers.delete(event.pointerId);
    syncWillChange();
    releasePointer(event);
    const finished = gestureRef.current;

    if (pointers.size > 0) {
      const rect = finished?.rect ?? containerRef.current?.getBoundingClientRect();
      if (rect) beginGesture(rect, finished?.pointerType ?? event.pointerType, false);
      if (hadMultiple && gestureRef.current) {
        gestureRef.current.moved = true;
        suppressClickRef.current = true;
      }
      return;
    }
    gestureRef.current = null;
    if (!finished) return;

    const current = viewRef.current;
    const layout = layoutRef.current;
    const now = performance.now();
    const elapsed = now - finished.startedAt;
    const wasPull =
      pullToDismiss && !pinchedRef.current && finished.pointerType !== "mouse" && finished.view.scale <= 1.01;

    if (wasPull && current.scale <= 1.01 && current.y > DISMISS_PX) {
      latestRef.current.onDismiss?.();
      return;
    }

    const isTap = !finished.moved && elapsed < 450;
    if (isTap && finished.pointerType !== "mouse") {
      const last = lastTapRef.current;
      const isDouble =
        last !== null && now - last.time < 320 && Math.hypot(event.clientX - last.x, event.clientY - last.y) < 32;
      if (isDouble) {
        lastTapRef.current = null;
        lastTouchDoubleTapRef.current = now;
        suppressClickRef.current = true;
        if (layout) toggleAt({ x: event.clientX, y: event.clientY }, finished.rect);
        return;
      }
      lastTapRef.current = { time: now, x: event.clientX, y: event.clientY };
    }

    if (isTap && !finished.startedOnImage && !suppressClickRef.current) {
      latestRef.current.onBackdropClick?.();
    } else if (!isTap && elapsed >= 450) {
      suppressClickRef.current = true;
    }

    settleCurrent(true);
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pointers = pointersRef.current;
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    syncWillChange();
    const finished = gestureRef.current;
    if (pointers.size > 0) {
      const rect = finished?.rect ?? containerRef.current?.getBoundingClientRect();
      if (rect) beginGesture(rect, finished?.pointerType ?? event.pointerType, false);
      return;
    }
    gestureRef.current = null;
    suppressClickRef.current = true;
    settleCurrent(true);
  };

  const handleDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (lastTouchDoubleTapRef.current !== null && performance.now() - lastTouchDoubleTapRef.current < 500) return;
    if (lastPointerTypeRef.current !== null && lastPointerTypeRef.current !== "mouse") return;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    toggleAt({ x: event.clientX, y: event.clientY }, rect);
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={setContainerNode}
          data-slot="image-canvas"
          className={cn(
            "relative flex size-full touch-none items-center justify-center overflow-hidden outline-none select-none",
            className,
          )}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onDoubleClick={handleDoubleClick}
        >
          <img
            ref={imgRef}
            src={src}
            alt={alt}
            draggable={false}
            onLoad={handleLoad}
            onError={() => onError?.()}
            onDragStart={(event) => event.preventDefault()}
            className="max-h-full max-w-full shrink-0 object-contain select-none"
            style={{
              width: ready ? ready.fitted.width : undefined,
              height: ready ? ready.fitted.height : undefined,
              ...(checkerboard ? CHECKERBOARD_STYLE : {}),
            }}
          />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={copyImage}>
          <Copy className="size-4" aria-hidden />
          Copy image
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => downloadImage(src, filename ?? alt)}>
          <Download className="size-4" aria-hidden />
          Download image
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => zoomStep(1)}>
          <ZoomIn className="size-4" aria-hidden />
          Zoom in
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => zoomStep(-1)}>
          <ZoomOut className="size-4" aria-hidden />
          Zoom out
        </ContextMenuItem>
        <ContextMenuItem onSelect={resetZoom}>
          <Maximize2 className="size-4" aria-hidden />
          Fit to screen
        </ContextMenuItem>
        <ContextMenuItem onSelect={zoomActual}>
          <Scan className="size-4" aria-hidden />
          Actual size (100%)
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
