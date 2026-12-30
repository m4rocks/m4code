/** Copying an image to the clipboard as PNG, and downloading it from its source. */

const FALLBACK_RASTER_SIZE = 512;

function dataUrlToBlob(src: string): Blob {
  const comma = src.indexOf(",");
  if (comma === -1) throw new Error("Malformed data URL");
  const header = src.slice(5, comma);
  const payload = src.slice(comma + 1);
  const base64 = /;base64$/i.test(header);
  const mime = header.replace(/;base64$/i, "").split(";")[0]?.trim() || "application/octet-stream";
  if (base64) {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(payload)], { type: mime });
}

async function readImageBlob(src: string): Promise<Blob> {
  if (/^data:/i.test(src)) return dataUrlToBlob(src);
  const response = await fetch(src);
  if (!response.ok && response.status !== 0) throw new Error(`HTTP ${response.status}`);
  return response.blob();
}

function loadViaImageElement(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not load the image"));
    };
    image.src = url;
  });
}

async function loadImage(blob: Blob): Promise<CanvasImageSource & { width: number; height: number; naturalWidth?: number; naturalHeight?: number }> {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(blob);
    } catch {
      // Fall back to HTMLImageElement (e.g. for SVGs where createImageBitmap rejects).
    }
  }
  return loadViaImageElement(blob);
}

async function toPngBlob(blob: Blob): Promise<Blob> {
  const source = await loadImage(blob);
  const width = source.naturalWidth || source.width || FALLBACK_RASTER_SIZE;
  const height = source.naturalHeight || source.height || FALLBACK_RASTER_SIZE;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not draw the image");
  context.drawImage(source, 0, 0, width, height);
  if (typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap) source.close();
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((png) => {
      if (png) resolve(png);
      else reject(new Error("Could not encode the image"));
    }, "image/png");
  });
}

async function resolvePngBlob(src: string): Promise<Blob> {
  const blob = await readImageBlob(src);
  return blob.type === "image/png" ? blob : toPngBlob(blob);
}

/**
 * Copies the image at `src` as a PNG clipboard item. Initiates `clipboard.write` synchronously with a Promise-backed
 * `ClipboardItem` so WebKit/Safari preserves the user gesture, and decodes `data:` URLs locally so packaged Electron
 * CSP does not block tool screenshots.
 */
export async function copyImageToClipboard(src: string): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || typeof navigator.clipboard?.write !== "function") return false;
    if (typeof ClipboardItem === "undefined") return false;
    const pngPromise = resolvePngBlob(src);
    await Promise.all([navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]), pngPromise]);
    return true;
  } catch {
    return false;
  }
}

function sanitizeFilename(filename: string | undefined): string {
  const trimmed = (filename ?? "").trim();
  if (trimmed === "") return "image.png";
  const base = trimmed.split(/[\\/]/).pop() ?? "";
  const clean = Array.from(base)
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f && !'<>:"|?*'.includes(char);
    })
    .join("")
    .trim();
  return clean === "" ? "image.png" : clean;
}

function clickAnchor(href: string, download?: string, blank = false): void {
  const link = document.createElement("a");
  link.href = href;
  if (download !== undefined) link.download = download;
  if (blank) link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.style.display = "none";
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
  }
}

function isCrossOriginHttp(src: string): boolean {
  if (!/^https?:\/\//i.test(src)) return false;
  if (typeof window === "undefined" || !window.location?.origin) return true;
  try {
    return new URL(src, window.location.href).origin !== window.location.origin;
  } catch {
    return true;
  }
}

/** Starts a browser download for the image at `src` without navigating the app tab away on cross-origin URLs. */
export function downloadImage(src: string, filename?: string): void {
  const name = sanitizeFilename(filename);
  if (!isCrossOriginHttp(src)) {
    clickAnchor(src, name);
    return;
  }
  void fetch(src)
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.blob();
    })
    .then((blob) => {
      const url = URL.createObjectURL(blob);
      clickAnchor(url, name);
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    })
    .catch(() => {
      clickAnchor(src, undefined, true);
    });
}
