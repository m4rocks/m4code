import { describe, expect, it } from "vite-plus/test";

import {
  actualScale,
  clampPan,
  DISMISS_PX,
  DOUBLE_TAP_SCALE,
  FIT_VIEW,
  MAX_SCALE,
  MIN_SCALE,
  pinchView,
  RUBBER_MIN_SCALE,
  settleView,
  stepScale,
  toggleZoomAtPoint,
  wheelNextScale,
  zoomAroundPoint,
} from "./imageZoom.logic";

describe("image zoom constants", () => {
  it("exposes the expected limits and steps", () => {
    expect(MIN_SCALE).toBe(1);
    expect(MAX_SCALE).toBe(8);
    expect(RUBBER_MIN_SCALE).toBe(0.6);
    expect(DOUBLE_TAP_SCALE).toBe(2.5);
    expect(DISMISS_PX).toBe(120);
    expect(FIT_VIEW).toEqual({ scale: 1, x: 0, y: 0 });
  });
});

describe("actualScale", () => {
  it("returns 1 when the fitted size is zero or the natural image is smaller", () => {
    expect(actualScale({ width: 800, height: 600 }, { width: 0, height: 0 })).toBe(1);
    expect(actualScale({ width: 800, height: 600 }, { width: 400, height: 0 })).toBe(1);
    expect(actualScale({ width: 200, height: 150 }, { width: 400, height: 300 })).toBe(1);
  });

  it("measures natural pixels against the fitted box without capping large images", () => {
    expect(actualScale({ width: 800, height: 600 }, { width: 400, height: 300 })).toBe(2);
    expect(actualScale({ width: 1200, height: 900 }, { width: 400, height: 300 })).toBe(3);
    expect(actualScale({ width: 10000, height: 7500 }, { width: 400, height: 300 })).toBe(25);
  });
});

describe("clampPan", () => {
  const container = { width: 800, height: 600 };
  const fitted = { width: 500, height: 400 };

  it("centers an image that fits on each axis", () => {
    expect(clampPan({ scale: 1, x: 120, y: -80 }, container, fitted)).toEqual({ scale: 1, x: 0, y: 0 });
    expect(clampPan({ scale: 1.5, x: 120, y: -80 }, container, fitted)).toEqual({ scale: 1.5, x: 0, y: 0 });
  });

  it("clamps pan to the overflow on axes where the image is larger", () => {
    // 500x400 at 3x is 1500x1200, so the half-overflow is 350x300.
    expect(clampPan({ scale: 3, x: 1000, y: -1000 }, container, fitted)).toEqual({ scale: 3, x: 350, y: -300 });
    expect(clampPan({ scale: 3, x: 120, y: -90 }, container, fitted)).toEqual({ scale: 3, x: 120, y: -90 });
    // 500x400 at 2x is 1000x800, wider than 800 but taller than 600.
    expect(clampPan({ scale: 2, x: 500, y: -500 }, { width: 800, height: 1000 }, fitted)).toEqual({ scale: 2, x: 100, y: 0 });
  });
});

describe("zoomAroundPoint", () => {
  const center = { x: 500, y: 400 };

  it("resets to the fit view at or below MIN_SCALE", () => {
    expect(zoomAroundPoint({ scale: 2, x: -50, y: 20 }, 0.5, { x: 600, y: 400 }, center)).toEqual(FIT_VIEW);
    expect(zoomAroundPoint({ scale: 2, x: -50, y: 20 }, MIN_SCALE, { x: 600, y: 400 }, center)).toEqual(FIT_VIEW);
  });

  it("keeps the image point under the pointer fixed", () => {
    const from = { scale: 1, x: 0, y: 0 };
    const point = { x: 600, y: 450 };
    const next = zoomAroundPoint(from, 2, point, center);
    expect(next).toEqual({ scale: 2, x: -100, y: -50 });
    // The image coordinate under the point is unchanged.
    expect((point.x - center.x - next.x) / next.scale).toBeCloseTo(point.x - center.x - from.x);
    expect((point.y - center.y - next.y) / next.scale).toBeCloseTo(point.y - center.y - from.y);
  });

  it("keeps the anchor across a second zoom step", () => {
    const from = { scale: 2, x: -100, y: -50 };
    const point = { x: 600, y: 450 };
    const next = zoomAroundPoint(from, 4, point, center);
    expect(next.scale).toBe(4);
    expect(next.x).toBeCloseTo(-300);
    expect(next.y).toBeCloseTo(-150);
  });

  it("clamps the scale to MAX_SCALE and clamps pan when bounds are given", () => {
    const clamped = zoomAroundPoint({ scale: 4, x: 0, y: 0 }, 20, { x: 500, y: 400 }, center);
    expect(clamped.scale).toBe(MAX_SCALE);

    // 500x400 fitted in 800x600 at 2x leaves 100x100 of overflow.
    const bounded = zoomAroundPoint(
      { scale: 1, x: 0, y: 0 },
      2,
      { x: 700, y: 450 },
      center,
      { container: { width: 800, height: 600 }, fitted: { width: 500, height: 400 } },
    );
    expect(bounded).toEqual({ scale: 2, x: -100, y: -50 });
  });
});

describe("pinchView", () => {
  const center = { x: 500, y: 400 };

  it("doubles the scale around the midpoint when the fingers spread", () => {
    const view = pinchView(
      { view: FIT_VIEW, midX: 600, midY: 400, distance: 100 },
      { midX: 600, midY: 400, distance: 200 },
      center,
    );
    expect(view).toEqual({ scale: 2, x: -100, y: 0 });
  });

  it("moves with the midpoint when its distance stays the same", () => {
    const view = pinchView(
      { view: FIT_VIEW, midX: 600, midY: 400, distance: 100 },
      { midX: 630, midY: 380, distance: 100 },
      center,
    );
    expect(view).toEqual({ scale: 1, x: 30, y: -20 });
  });

  it("anchors to the image point under the starting midpoint from a zoomed view", () => {
    const view = pinchView(
      { view: { scale: 2, x: -100, y: 0 }, midX: 600, midY: 400, distance: 100 },
      { midX: 650, midY: 400, distance: 100 },
      center,
    );
    expect(view).toEqual({ scale: 2, x: -50, y: 0 });
  });

  it("clamps live scale between RUBBER_MIN_SCALE and MAX_SCALE", () => {
    const tiny = pinchView(
      { view: FIT_VIEW, midX: 500, midY: 400, distance: 100 },
      { midX: 500, midY: 400, distance: 0 },
      center,
    );
    expect(tiny.scale).toBe(RUBBER_MIN_SCALE);

    const huge = pinchView(
      { view: FIT_VIEW, midX: 500, midY: 400, distance: 100 },
      { midX: 500, midY: 400, distance: 10000 },
      center,
    );
    expect(huge.scale).toBe(MAX_SCALE);
  });
});

describe("wheelNextScale", () => {
  it("zooms in on a negative delta and out on a positive one", () => {
    expect(wheelNextScale(1, -100, false)).toBeGreaterThan(1);
    expect(wheelNextScale(2, 100, false)).toBeLessThan(2);
  });

  it("uses the more sensitive trackpad factor when ctrlKey is set", () => {
    expect(wheelNextScale(1, -100, false)).toBeCloseTo(Math.exp(0.2));
    expect(wheelNextScale(1, -100, true)).toBeCloseTo(Math.exp(1));
  });

  it("clamps to MIN_SCALE and MAX_SCALE", () => {
    expect(wheelNextScale(1, 100000, false)).toBe(MIN_SCALE);
    expect(wheelNextScale(2, -100000, false)).toBe(MAX_SCALE);
  });
});

describe("stepScale", () => {
  it("steps up and down cleanly", () => {
    expect(stepScale(1, 1)).toBe(1.25);
    expect(stepScale(1.25, -1)).toBe(1);
    expect(stepScale(2, 1)).toBe(2.5);
  });

  it("clamps at the limits", () => {
    expect(stepScale(MAX_SCALE, 1)).toBe(MAX_SCALE);
    expect(stepScale(1, -1)).toBe(MIN_SCALE);
  });
});

describe("toggleZoomAtPoint", () => {
  const container = { width: 1000, height: 800 };
  const fitted = { width: 500, height: 400 };
  const center = { x: 500, y: 400 };

  it("zooms to the double-tap scale around the point when at fit", () => {
    const next = toggleZoomAtPoint(FIT_VIEW, { x: 500, y: 400 }, center, container, fitted);
    expect(next.scale).toBe(DOUBLE_TAP_SCALE);
    expect(next.x).toBe(0);
    expect(next.y).toBe(0);
  });

  it("accounts for the pointer offset and clamps to the container", () => {
    // Raw x would be 100 - 100 * 2.5 = -150; the overflow is (1250 - 1000) / 2 = 125.
    const next = toggleZoomAtPoint(FIT_VIEW, { x: 600, y: 400 }, center, container, fitted);
    expect(next).toEqual({ scale: 2.5, x: -125, y: 0 });
  });

  it("returns to fit when already zoomed past the threshold", () => {
    expect(toggleZoomAtPoint({ scale: 1.06, x: 10, y: 10 }, { x: 600, y: 400 }, center, container, fitted)).toEqual(FIT_VIEW);
    expect(toggleZoomAtPoint({ scale: 2, x: -100, y: 0 }, { x: 600, y: 400 }, center, container, fitted)).toEqual(FIT_VIEW);
  });
});

describe("settleView", () => {
  const container = { width: 800, height: 600 };
  const fitted = { width: 500, height: 400 };

  it("snaps back to fit when close to 1x", () => {
    expect(settleView({ scale: 1.01, x: 40, y: 30 }, container, fitted)).toEqual(FIT_VIEW);
    expect(settleView({ scale: 0.8, x: 10, y: 10 }, container, fitted)).toEqual(FIT_VIEW);
  });

  it("clamps scale and pan otherwise", () => {
    expect(settleView({ scale: 20, x: 1000, y: -1000 }, container, fitted)).toEqual({ scale: 8, x: 1000, y: -1000 });
    expect(settleView({ scale: 1.5, x: 80, y: -40 }, container, fitted)).toEqual({ scale: 1.5, x: 0, y: 0 });
    expect(settleView({ scale: 3, x: 1000, y: -1000 }, container, fitted)).toEqual({ scale: 3, x: 350, y: -300 });
  });
});
