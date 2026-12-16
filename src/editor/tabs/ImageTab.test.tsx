import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { api } from "@/runtime/api";
import { ImageTab } from "./ImageTab";

vi.mock("@/runtime/api", () => ({ api: { downloadImageFile: vi.fn() } }));
vi.mock("@/runtime/boot", () => ({ currentRuntime: () => null, subscribeHostEvents: () => () => {} }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("loads from the tab's host, switches to actual size and releases the preview when closed", async () => {
  vi.mocked(api.downloadImageFile).mockResolvedValue(new Blob(["image"], { type: "image/png" }));
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const { unmount } = render(
    <ImageTab tab={{ kind: "file", path: "/app/photo.PNG", hostId: "laptop" }}>Source</ImageTab>,
  );
  const image = await screen.findByRole("img", { name: "photo.PNG" });
  expect(api.downloadImageFile).toHaveBeenCalledWith("/app/photo.PNG", "laptop");
  const url = image.getAttribute("src");
  expect(url).toMatch(/^blob:/);
  fireEvent.click(screen.getByRole("button", { name: "100%" }));
  expect(screen.getByRole("button", { name: "Fit" })).toBeTruthy();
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
