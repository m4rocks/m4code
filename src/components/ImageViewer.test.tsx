import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { NARROW_QUERY } from "@/hooks/useMediaQuery";

import { ImageCanvas, type ImageCanvasHandle } from "./ImageCanvas";
import { ImageViewer } from "./ImageViewer";

const mocks = vi.hoisted(() => ({
  copyImageToClipboard: vi.fn(),
  downloadImage: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/copyImage", () => ({
  copyImageToClipboard: mocks.copyImageToClipboard,
  downloadImage: mocks.downloadImage,
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));

function mockNarrow(narrow: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query === NARROW_QUERY ? narrow : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function loadImage(image: HTMLImageElement, width: number, height: number) {
  Object.defineProperty(image, "naturalWidth", { value: width, configurable: true });
  Object.defineProperty(image, "naturalHeight", { value: height, configurable: true });
  fireEvent.load(image);
}

function preparedCanvas(natural = { width: 2000, height: 2000 }, box = { width: 800, height: 800 }) {
  const canvas = document.querySelector('[data-slot="image-canvas"]') as HTMLElement;
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(rect(0, 0, box.width, box.height));
  const image = within(canvas).getByRole("img") as HTMLImageElement;
  loadImage(image, natural.width, natural.height);
  return { canvas, image };
}

beforeEach(() => {
  mockNarrow(false);
  mocks.copyImageToClipboard.mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ImageCanvas", () => {
  it("reports dimensions and settles imperative zoom, wheel zoom and pan through direct transforms", () => {
    const onScaleChange = vi.fn();
    const onLoadDimensions = vi.fn();
    const canvasRef = createRef<ImageCanvasHandle>();
    render(
      <ImageCanvas
        src="blob:photo"
        alt="Photo"
        canvasRef={canvasRef}
        onScaleChange={onScaleChange}
        onLoadDimensions={onLoadDimensions}
      />,
    );
    const { canvas, image } = preparedCanvas();

    expect(onLoadDimensions).toHaveBeenCalledWith(2000, 2000);
    expect(onScaleChange).toHaveBeenLastCalledWith(1, 2.5);

    act(() => canvasRef.current?.zoomIn());
    expect(canvasRef.current?.getScale()).toBe(1.25);
    expect(image.style.transform).toBe("translate3d(0px, 0px, 0) scale(1.25)");
    expect(image.classList.contains("transition-transform")).toBe(true);
    expect(onScaleChange).toHaveBeenLastCalledWith(1.25, 2.5);

    act(() => canvasRef.current?.zoomActual());
    expect(image.style.transform).toContain("scale(2.5)");

    act(() => canvasRef.current?.resetZoom());
    expect(canvasRef.current?.getScale()).toBe(1);
    expect(image.style.transform).toBe("translate3d(0px, 0px, 0) scale(1)");

    const wheel = new WheelEvent("wheel", {
      deltaY: -120,
      clientX: 400,
      clientY: 400,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      canvas.dispatchEvent(wheel);
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(image.classList.contains("transition-transform")).toBe(false);
    expect(canvasRef.current?.getScale()).toBeGreaterThan(1);

    act(() => canvasRef.current?.resetZoom());
    act(() => canvasRef.current?.zoomIn());
    act(() => canvasRef.current?.zoomIn());
    act(() => canvasRef.current?.zoomIn());
    const before = image.style.transform;
    fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 100, clientY: 100 });
    expect(image.classList.contains("transition-transform")).toBe(false);
    fireEvent.pointerMove(canvas, { pointerId: 1, pointerType: "mouse", clientX: 140, clientY: 130 });
    expect(image.style.transform).not.toBe(before);
    expect(image.style.transform).toContain("translate3d(40px, 30px, 0)");
    fireEvent.pointerUp(canvas, { pointerId: 1, pointerType: "mouse", clientX: 140, clientY: 130 });
    expect(canvasRef.current?.getScale()).toBeCloseTo(1.953125);
  });

  it("does not leave will-change stuck after a wheel event before the image is ready", () => {
    render(<ImageCanvas src="blob:photo" alt="Photo" />);
    const canvas = document.querySelector('[data-slot="image-canvas"]') as HTMLElement;
    const image = within(canvas).getByRole("img") as HTMLImageElement;
    act(() => {
      canvas.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -120, clientX: 400, clientY: 400, bubbles: true, cancelable: true }),
      );
    });
    expect(image.classList.contains("will-change-transform")).toBe(false);
  });

  it("re-reads the container rect at the start of each wheel burst", () => {
    render(<ImageCanvas src="blob:photo" alt="Photo" />);
    const { canvas } = preparedCanvas();
    const rectSpy = vi.mocked(canvas.getBoundingClientRect);
    rectSpy.mockReturnValue(rect(120, 80, 800, 800));
    rectSpy.mockClear();
    const wheel = () => {
      act(() => {
        canvas.dispatchEvent(
          new WheelEvent("wheel", { deltaY: -120, clientX: 400, clientY: 400, bubbles: true, cancelable: true }),
        );
      });
    };
    wheel();
    expect(rectSpy).toHaveBeenCalledTimes(1);
    wheel();
    expect(rectSpy).toHaveBeenCalledTimes(1);
  });

  it("toggles zoom on double-click and touch double-tap, and ignores right mouse buttons", () => {
    render(<ImageCanvas src="blob:photo" alt="Photo" />);
    const { canvas, image } = preparedCanvas();

    fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: "mouse", button: 2, clientX: 50, clientY: 50 });
    expect(canvas.style.cursor).toBe("default");

    fireEvent.doubleClick(canvas, { clientX: 400, clientY: 400 });
    expect(image.style.transform).toContain("scale(2.5)");
    expect(image.classList.contains("transition-transform")).toBe(true);

    fireEvent.doubleClick(canvas, { clientX: 400, clientY: 400 });
    expect(image.style.transform).toBe("translate3d(0px, 0px, 0) scale(1)");

    const tap = (id: number) => {
      fireEvent.pointerDown(canvas, { pointerId: id, pointerType: "touch", button: 0, clientX: 400, clientY: 400 });
      fireEvent.pointerUp(canvas, { pointerId: id, pointerType: "touch", button: 0, clientX: 400, clientY: 400 });
    };
    tap(2);
    tap(3);
    expect(image.style.transform).toContain("scale(2.5)");
  });

  it("pinches with two touches and does not treat lifting them as a backdrop tap", () => {
    const onBackdropClick = vi.fn();
    render(<ImageCanvas src="blob:photo" alt="Photo" onBackdropClick={onBackdropClick} />);
    const { canvas, image } = preparedCanvas();

    const down = (id: number, x: number) =>
      fireEvent.pointerDown(canvas, { pointerId: id, pointerType: "touch", button: 0, clientX: x, clientY: 400 });
    down(1, 300);
    down(2, 500);
    fireEvent.pointerMove(canvas, { pointerId: 1, pointerType: "touch", clientX: 200, clientY: 400 });
    fireEvent.pointerMove(canvas, { pointerId: 2, pointerType: "touch", clientX: 600, clientY: 400 });
    expect(image.style.transform).toContain("scale(2)");
    fireEvent.pointerUp(canvas, { pointerId: 1, pointerType: "touch", button: 0, clientX: 200, clientY: 400 });
    fireEvent.pointerUp(canvas, { pointerId: 2, pointerType: "touch", button: 0, clientX: 600, clientY: 400 });
    expect(onBackdropClick).not.toHaveBeenCalled();
    expect(image.style.transform).toContain("scale(2)");
  });

  it("closes backdrop taps outside the image without closing image taps", () => {
    const onBackdropClick = vi.fn();
    render(<ImageCanvas src="blob:photo" alt="Photo" onBackdropClick={onBackdropClick} />);
    const { canvas, image } = preparedCanvas();

    fireEvent.pointerDown(image, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(image, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 100, clientY: 100 });
    expect(onBackdropClick).not.toHaveBeenCalled();

    fireEvent.pointerDown(canvas, { pointerId: 2, pointerType: "mouse", button: 0, clientX: 5, clientY: 5 });
    fireEvent.pointerUp(canvas, { pointerId: 2, pointerType: "mouse", button: 0, clientX: 5, clientY: 5 });
    expect(onBackdropClick).toHaveBeenCalledTimes(1);

    fireEvent.click(canvas);
    expect(onBackdropClick).toHaveBeenCalledTimes(1);
  });

  it("pulls down to dismiss at fit while dimming its backdrop", () => {
    mockNarrow(true);
    const onDismiss = vi.fn();
    const backdropRef = createRef<HTMLDivElement>();
    render(
      <>
        <div ref={backdropRef} />
        <ImageCanvas src="blob:photo" alt="Photo" pullToDismiss onDismiss={onDismiss} backdropRef={backdropRef} />
      </>,
    );
    const { canvas, image } = preparedCanvas();

    fireEvent.pointerDown(image, { pointerId: 1, pointerType: "touch", button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(image, { pointerId: 1, pointerType: "touch", clientX: 100, clientY: 300 });
    expect(image.style.transform).toContain("translate3d(0px, 200px, 0)");
    expect(Number(backdropRef.current!.style.opacity)).toBeLessThan(1);

    fireEvent.pointerUp(image, { pointerId: 1, pointerType: "touch", button: 0, clientX: 100, clientY: 300 });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(canvas, { pointerId: 2, pointerType: "touch", button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(canvas, { pointerId: 2, pointerType: "touch", clientX: 100, clientY: 130 });
    fireEvent.pointerUp(canvas, { pointerId: 2, pointerType: "touch", button: 0, clientX: 100, clientY: 130 });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(backdropRef.current!.style.opacity).toBe("1");
  });

  it("offers copy, download and zoom actions from the context menu", async () => {
    render(<ImageCanvas src="blob:photo" alt="Photo" filename="photo.png" />);
    const { canvas } = preparedCanvas();

    fireEvent.contextMenu(canvas);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy image" }));
    await waitFor(() => expect(mocks.copyImageToClipboard).toHaveBeenCalledWith("blob:photo"));
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("Image copied"));

    fireEvent.contextMenu(canvas);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Download image" }));
    expect(mocks.downloadImage).toHaveBeenCalledWith("blob:photo", "photo.png");
  });
});

describe("ImageViewer", () => {
  it("opens a frameless desktop lightbox with a floating pill, shortcuts and no autofocus ring", async () => {
    const onOpenChange = vi.fn();
    render(
      <ImageViewer open alt="Photo" src="blob:photo" filename="photo.png" onOpenChange={onOpenChange} />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Photo" });
    expect(dialog.className).toContain("fixed inset-0");
    expect(dialog.className).toContain("bg-transparent");
    expect(dialog.className).toContain("outline-none");
    expect(dialog.className).toContain("border-0");
    expect(document.querySelector('[data-slot="dialog-overlay"]')).toBeNull();

    const close = screen.getByRole("button", { name: "Close" });
    expect(document.activeElement).toBe(dialog);
    expect(document.activeElement).not.toBe(close);
    expect(screen.getByRole("button", { name: "Zoom out" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Actual size (1:1, 100%)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy image" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download image" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Zoom 100%, reset to fit" })).toBeTruthy();

    const backdrop = dialog.querySelector('[aria-hidden="true"]') as HTMLElement;
    expect(backdrop.className).toContain("bg-background/50");
    expect(backdrop.className).not.toContain("backdrop-blur");

    const canvas = dialog.querySelector('[data-slot="image-canvas"]') as HTMLElement;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(rect(0, 0, 1000, 800));
    const image = screen.getByRole("img", { name: "Photo" }) as HTMLImageElement;
    loadImage(image, 2000, 1000);

    // Clicking the image (including a pointer-captured click on container) must not dismiss the lightbox.
    fireEvent.pointerDown(image, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 500, clientY: 400 });
    fireEvent.pointerUp(canvas, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 500, clientY: 400 });
    fireEvent.click(canvas);
    expect(onOpenChange).not.toHaveBeenCalled();

    // Fitted 2000x1000 inside 1000x800 is 50% of natural size; 1:1 reaches 100%.
    expect(await screen.findByRole("button", { name: "Zoom 50%, reset to fit" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "1" });
    expect(await screen.findByRole("button", { name: "Zoom 100%, reset to fit" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "0" });
    expect(await screen.findByRole("button", { name: "Zoom 50%, reset to fit" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "+" });
    expect(await screen.findByRole("button", { name: "Zoom 63%, reset to fit" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "-" });
    expect(await screen.findByRole("button", { name: "Zoom 50%, reset to fit" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "c", metaKey: true });
    await waitFor(() => expect(mocks.copyImageToClipboard).toHaveBeenCalledWith("blob:photo"));

    fireEvent.click(close);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("uses a dark mobile backdrop, compact top bar and pull-down to close", async () => {
    mockNarrow(true);
    const onOpenChange = vi.fn();
    render(<ImageViewer open alt="Trip" src="blob:trip" onOpenChange={onOpenChange} />);
    const dialog = await screen.findByRole("dialog", { name: "Trip" });
    const backdrop = dialog.querySelector('[aria-hidden="true"]') as HTMLElement;
    expect(backdrop.className).toContain("bg-black");
    expect(screen.getByRole("button", { name: "Copy image" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download image" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();

    const canvas = dialog.querySelector('[data-slot="image-canvas"]') as HTMLElement;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(rect(0, 0, 390, 844));
    const image = screen.getByRole("img", { name: "Trip" }) as HTMLImageElement;
    loadImage(image, 1000, 1000);

    fireEvent.pointerDown(image, { pointerId: 1, pointerType: "touch", button: 0, clientX: 190, clientY: 200 });
    fireEvent.pointerMove(image, { pointerId: 1, pointerType: "touch", clientX: 190, clientY: 420 });
    expect(Number(backdrop.style.opacity)).toBeLessThan(1);
    fireEvent.pointerUp(image, { pointerId: 1, pointerType: "touch", button: 0, clientX: 190, clientY: 420 });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
