import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { copyImageToClipboard } from "@/lib/copyImage";
import { api } from "@/runtime/api";
import { ImageTab } from "./ImageTab";

const canvas = vi.hoisted(() => ({
  zoomIn: vi.fn(),
  zoomOut: vi.fn(),
  resetZoom: vi.fn(),
  zoomActual: vi.fn(),
}));

vi.mock("@/runtime/api", () => ({ api: { downloadImageFile: vi.fn() } }));
vi.mock("@/runtime/boot", () => ({ subscribeHostEvents: () => () => {} }));
vi.mock("@/lib/copyImage", () => ({ copyImageToClipboard: vi.fn(), downloadImage: vi.fn() }));
vi.mock("@/components/ImageViewer", () => ({
  ImageViewer: ({ open, alt }: { open: boolean; alt: string }) =>
    open ? <div role="dialog" aria-label={alt} /> : null,
}));
vi.mock("@/components/ImageCanvas", async () => {
  const React = await import("react");
  return {
    ImageCanvas: ({
      src,
      alt,
      canvasRef,
      onScaleChange,
      onLoadDimensions,
      onError,
    }: {
      src: string;
      alt: string;
      canvasRef?: React.Ref<unknown>;
      onScaleChange?: (scale: number, actualRatio: number) => void;
      onLoadDimensions?: (width: number, height: number) => void;
      onError?: () => void;
    }) => {
      React.useImperativeHandle(canvasRef, () => ({
        zoomIn: () => {
          canvas.zoomIn();
          onScaleChange?.(2, 1);
        },
        zoomOut: () => {
          canvas.zoomOut();
          onScaleChange?.(0.5, 1);
        },
        resetZoom: () => {
          canvas.resetZoom();
          onScaleChange?.(1, 1);
        },
        zoomActual: () => {
          canvas.zoomActual();
          onScaleChange?.(1, 1);
        },
        getScale: () => 1,
      }));
      return (
        <img
          src={src}
          alt={alt}
          onError={onError}
          onLoad={() => onLoadDimensions?.(640, 480)}
        />
      );
    },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it("loads from the tab's host, shows dimensions and releases the preview when closed", async () => {
  vi.mocked(api.downloadImageFile).mockResolvedValue(new Blob(["image"], { type: "image/png" }));
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const { unmount } = render(
    <ImageTab tab={{ kind: "file", path: "/app/photo.PNG", hostId: "laptop" }}>Source</ImageTab>,
  );
  const image = await screen.findByRole("img", { name: "photo.PNG" });
  expect(api.downloadImageFile).toHaveBeenCalledWith("/app/photo.PNG", "laptop");
  const url = image.getAttribute("src");
  expect(url).toMatch(/^blob:/);
  fireEvent.load(image);
  expect(screen.getByText("640 × 480")).toBeTruthy();
  unmount();
  expect(revoke).toHaveBeenCalledWith(url);
});

it("keeps SVG source accessible when the image cannot be decoded", async () => {
  vi.mocked(api.downloadImageFile).mockResolvedValue(new Blob(["broken"], { type: "image/svg+xml" }));
  render(<ImageTab tab={{ kind: "file", path: "/app/logo.svg" }}>Source</ImageTab>);
  fireEvent.error(await screen.findByRole("img"));
  expect(screen.getByText("This image could not be decoded.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Edit SVG" }));
  expect(screen.getByText("Source")).toBeTruthy();
});

it("drives zoom, copy and expand from the toolbar", async () => {
  vi.mocked(api.downloadImageFile).mockResolvedValue(new Blob(["image"], { type: "image/png" }));
  vi.mocked(copyImageToClipboard).mockResolvedValue(true);
  render(<ImageTab tab={{ kind: "file", path: "/app/photo.PNG" }}>Source</ImageTab>);
  const image = await screen.findByRole("img", { name: "photo.PNG" });
  const url = image.getAttribute("src");

  expect(screen.getByRole("button", { name: "100%" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  expect(canvas.zoomIn).toHaveBeenCalledTimes(1);
  expect(screen.getByText("200%")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Fit" }));
  expect(canvas.resetZoom).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "100%" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
  expect(canvas.zoomOut).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "100%" }));
  expect(canvas.zoomActual).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Copy image" }));
  expect(copyImageToClipboard).toHaveBeenCalledWith(url);
  await waitFor(() => expect(screen.getByRole("button", { name: "Copy image" }).getAttribute("title")).toBe("Copied"));

  fireEvent.click(screen.getByRole("button", { name: "Expand image" }));
  expect(screen.getByRole("dialog", { name: "photo.PNG" })).toBeTruthy();
});
