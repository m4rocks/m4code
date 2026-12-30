import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { copyImageToClipboard, downloadImage } from "./copyImage";

class FakeClipboardItem {
  readonly items: Record<string, Blob | Promise<Blob>>;
  constructor(items: Record<string, Blob | Promise<Blob>>) {
    this.items = items;
  }
}

const pngBlob = () => new Blob(["png"], { type: "image/png" });

function responseFor(blob: Blob, ok = true): Response {
  return { ok, status: ok ? 200 : 404, blob: async () => blob } as unknown as Response;
}

function setClipboard(write = vi.fn().mockResolvedValue(undefined)): ReturnType<typeof vi.fn> {
  vi.stubGlobal("navigator", { clipboard: { write } });
  return write;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("copyImageToClipboard", () => {
  it("returns false when the clipboard API or ClipboardItem is missing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);

    vi.stubGlobal("navigator", {});
    expect(await copyImageToClipboard("blob:image")).toBe(false);

    vi.stubGlobal("navigator", { clipboard: { write: vi.fn() } });
    vi.stubGlobal("ClipboardItem", undefined);
    expect(await copyImageToClipboard("blob:image")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("writes a PNG blob directly via a Promise-backed ClipboardItem without redrawing it", async () => {
    const write = setClipboard();
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    const blob = pngBlob();
    const fetchMock = vi.fn().mockResolvedValue(responseFor(blob));
    vi.stubGlobal("fetch", fetchMock);

    expect(await copyImageToClipboard("blob:image")).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("blob:image");
    expect(write).toHaveBeenCalledTimes(1);
    const [items] = write.mock.calls[0] as [FakeClipboardItem[]];
    expect(await items[0]!.items["image/png"]).toBe(blob);
  });

  it("decodes data URLs locally without calling fetch (Electron CSP safe)", async () => {
    const write = setClipboard();
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    expect(await copyImageToClipboard("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    const [items] = write.mock.calls[0] as [FakeClipboardItem[]];
    const resolved = await items[0]!.items["image/png"];
    expect(resolved).toBeInstanceOf(Blob);
    expect(resolved.type).toBe("image/png");
  });

  it("converts a non-PNG image to PNG through a canvas", async () => {
    const write = setClipboard();
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    const source = new Blob(["jpeg"], { type: "image/jpeg" });
    const png = new Blob(["converted"], { type: "image/png" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseFor(source)));
    const close = vi.fn();
    class FakeImageBitmap {
      width = 40;
      height = 30;
      close = close;
    }
    vi.stubGlobal("ImageBitmap", FakeImageBitmap);
    vi.stubGlobal("createImageBitmap", vi.fn(async () => new FakeImageBitmap()));
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () => ({ drawImage }) as unknown as CanvasRenderingContext2D,
    );
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      callback(png);
    });

    expect(await copyImageToClipboard("https://example.com/photo.jpg")).toBe(true);
    expect(drawImage).toHaveBeenCalledWith(expect.any(FakeImageBitmap), 0, 0, 40, 30);
    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), "image/png");
    expect(close).toHaveBeenCalled();
    const [items] = write.mock.calls[0] as [FakeClipboardItem[]];
    expect(await items[0]!.items["image/png"]).toBe(png);
  });

  it("falls back to an Image element when createImageBitmap rejects (e.g. sizeless SVG)", async () => {
    const write = setClipboard();
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    const png = new Blob(["converted"], { type: "image/png" });
    vi.stubGlobal("createImageBitmap", vi.fn().mockRejectedValue(new DOMException("InvalidStateError")));
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:source");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    class FakeImage {
      width = 0;
      height = 0;
      naturalWidth = 0;
      naturalHeight = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () => ({ drawImage }) as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      callback(png);
    });

    expect(await copyImageToClipboard("data:image/svg+xml;utf8,%3Csvg%20viewBox%3D%220%200%2010%2010%22/%3E")).toBe(true);
    expect(drawImage).toHaveBeenCalledWith(expect.any(FakeImage), 0, 0, 512, 512);
    expect(revoke).toHaveBeenCalledWith("blob:source");
    const [items] = write.mock.calls[0] as [FakeClipboardItem[]];
    expect(await items[0]!.items["image/png"]).toBe(png);
  });

  it("returns false on fetch, encoding or clipboard failures without throwing", async () => {
    setClipboard();
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));
    expect(await copyImageToClipboard("https://example.com/a.png")).toBe(false);

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseFor(pngBlob(), false)));
    expect(await copyImageToClipboard("https://example.com/a.png")).toBe(false);

    const failingWrite = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", { clipboard: { write: failingWrite } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseFor(pngBlob())));
    expect(await copyImageToClipboard("https://example.com/a.png")).toBe(false);

    vi.stubGlobal("navigator", { clipboard: { write: vi.fn().mockResolvedValue(undefined) } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseFor(new Blob(["x"], { type: "image/jpeg" }))));
    vi.stubGlobal("createImageBitmap", undefined);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:source");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    class BrokenImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onerror?.());
      }
    }
    vi.stubGlobal("Image", BrokenImage);
    expect(await copyImageToClipboard("blob:broken")).toBe(false);
  });
});

describe("downloadImage", () => {
  it("clicks a temporary link directly for same-origin or blob sources", () => {
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });

    downloadImage("blob:photo", "photo.png");

    expect(clicked).toHaveLength(1);
    const link = clicked[0]!;
    expect(link.getAttribute("href")).toBe("blob:photo");
    expect(link.download).toBe("photo.png");
    expect(link.isConnected).toBe(false);
  });

  it("opens cross-origin URLs in a new tab when CORS fetch fails instead of navigating away", async () => {
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("CORS")));

    downloadImage("https://other-origin.example/photo.png", "photo.png");
    await new Promise((r) => setTimeout(r, 0));

    expect(clicked).toHaveLength(1);
    expect(clicked[0]!.getAttribute("href")).toBe("https://other-origin.example/photo.png");
    expect(clicked[0]!.target).toBe("_blank");
  });

  it("falls back to image.png for an empty filename and strips path or unsafe characters", () => {
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });

    downloadImage("blob:x", "");
    expect(clicked[0]!.download).toBe("image.png");

    downloadImage("blob:x", "   ");
    expect(clicked[1]!.download).toBe("image.png");

    downloadImage("blob:x", "folder/evil:name?.png");
    expect(clicked[2]!.download).toBe("evilname.png");
  });
});
