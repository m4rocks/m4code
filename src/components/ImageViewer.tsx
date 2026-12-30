import { Copy, Download, Minus, Plus, X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { useNarrow } from "@/hooks/useMediaQuery";
import { copyImageToClipboard, downloadImage } from "@/lib/copyImage";
import { cn } from "@/lib/utils";
import { backdropClassName } from "@/ui/backdrop";
import { Button } from "@/ui/button";
import { Dialog, DialogTitle } from "@/ui/dialog";

import { ImageCanvas, type ImageCanvasHandle } from "./ImageCanvas";

export interface ImageViewerProps {
  src: string;
  alt: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  filename?: string;
}

const FULLSCREEN =
  "fixed inset-0 z-50 h-dvh w-screen overflow-hidden border-0 bg-transparent p-0 shadow-none ring-0 outline-none focus:outline-none focus-visible:outline-none";

/**
 * A picture at full size in a frameless lightbox on every screen. Desktop gets a floating control pill, wheel and
 * trackpad zoom, and keyboard shortcuts; touch screens pinch, pan, double-tap, pull down to close, and long-press for
 * the image menu.
 */
export function ImageViewer({ src, alt, open, onOpenChange, filename }: ImageViewerProps) {
  const narrow = useNarrow();
  const canvasRef = useRef<ImageCanvasHandle>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState({ scale: 1, actualRatio: 1 });
  const percent = Math.round((zoom.scale / (zoom.actualRatio || 1)) * 100);

  const copyImage = useCallback(() => {
    void copyImageToClipboard(src).then((ok) => {
      if (ok) toast.success("Image copied");
      else toast.error("Couldn't copy image");
    });
  }, [src]);

  const download = useCallback(() => {
    downloadImage(src, filename ?? alt);
  }, [src, filename, alt]);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) setZoom({ scale: 1, actualRatio: 1 });
      onOpenChange(next);
    },
    [onOpenChange],
  );

  useEffect(() => {
    if (!open || narrow) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")
      ) {
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (mod && !event.altKey && event.key.toLowerCase() === "c") {
        event.preventDefault();
        copyImage();
        return;
      }
      if (mod || event.altKey) return;
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        canvasRef.current?.zoomIn();
      } else if (event.key === "-") {
        event.preventDefault();
        canvasRef.current?.zoomOut();
      } else if (event.key === "0") {
        event.preventDefault();
        canvasRef.current?.resetZoom();
      } else if (event.key === "1") {
        event.preventDefault();
        canvasRef.current?.zoomActual();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, narrow, copyImage]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPrimitive.Portal data-slot="dialog-portal">
        <DialogPrimitive.Content
          ref={contentRef}
          tabIndex={-1}
          data-slot="dialog-content"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.focus({ preventScroll: true });
          }}
          className={FULLSCREEN}
        >
          <DialogTitle className="sr-only">{alt || "Image"}</DialogTitle>
          <div
            ref={backdropRef}
            aria-hidden
            className={cn("absolute inset-0", narrow ? "bg-black" : backdropClassName)}
          />
          <div className="absolute inset-0">
            <ImageCanvas
              src={src}
              alt={alt}
              filename={filename}
              checkerboard
              pullToDismiss={narrow}
              onDismiss={() => handleOpenChange(false)}
              onBackdropClick={() => handleOpenChange(false)}
              backdropRef={backdropRef}
              canvasRef={canvasRef}
              onScaleChange={(scale, actualRatio) => setZoom({ scale, actualRatio })}
              className={cn("size-full", !narrow && "p-12")}
            />
          </div>

        {narrow ? (
          <div className="pointer-events-none absolute inset-x-0 top-[max(0.75rem,env(safe-area-inset-top))] z-10 flex items-center justify-end gap-2 px-3">
            <button
              type="button"
              aria-label="Copy image"
              title="Copy image"
              onClick={copyImage}
              className="pointer-events-auto grid size-10 place-items-center rounded-full bg-black/55 text-white ring-1 ring-white/15 outline-none backdrop-blur-md focus-visible:ring-2 focus-visible:ring-white/60 active:bg-black/75"
            >
              <Copy className="size-4" aria-hidden />
            </button>
            <button
              type="button"
              aria-label="Download image"
              title="Download image"
              onClick={download}
              className="pointer-events-auto grid size-10 place-items-center rounded-full bg-black/55 text-white ring-1 ring-white/15 outline-none backdrop-blur-md focus-visible:ring-2 focus-visible:ring-white/60 active:bg-black/75"
            >
              <Download className="size-4" aria-hidden />
            </button>
            <button
              type="button"
              aria-label="Close"
              title="Close"
              onClick={() => handleOpenChange(false)}
              className="pointer-events-auto grid size-10 place-items-center rounded-full bg-black/55 text-white ring-1 ring-white/15 outline-none backdrop-blur-md focus-visible:ring-2 focus-visible:ring-white/60 active:bg-black/75"
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
        ) : (
          <>
            <button
              type="button"
              aria-label="Close"
              title="Close"
              onClick={() => handleOpenChange(false)}
              className="absolute top-4 right-4 z-10 grid size-9 place-items-center rounded-full bg-background/85 text-foreground shadow-lg ring-1 ring-border outline-none backdrop-blur-md transition-colors hover:bg-background focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-4" aria-hidden />
            </button>
            <div className="pointer-events-none absolute inset-x-0 bottom-6 z-10 flex justify-center px-4">
              <div className="pointer-events-auto flex items-center gap-1 rounded-full bg-background/85 p-1 shadow-lg ring-1 ring-border backdrop-blur-md">
                <Button
                  variant="ghost"
                  size="icon-compact"
                  aria-label="Zoom out"
                  title="Zoom out (-)"
                  className="rounded-full"
                  onClick={() => canvasRef.current?.zoomOut()}
                >
                  <Minus className="size-4" aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="compact"
                  aria-label={`Zoom ${percent}%, reset to fit`}
                  title="Reset to fit (0)"
                  className="min-w-14 rounded-full px-2.5 text-2sm tabular-nums"
                  onClick={() => canvasRef.current?.resetZoom()}
                >
                  {percent}%
                </Button>
                <Button
                  variant="ghost"
                  size="icon-compact"
                  aria-label="Zoom in"
                  title="Zoom in (+)"
                  className="rounded-full"
                  onClick={() => canvasRef.current?.zoomIn()}
                >
                  <Plus className="size-4" aria-hidden />
                </Button>
                <div className="mx-1 h-5 w-px bg-border" aria-hidden />
                <Button
                  variant="ghost"
                  size="compact"
                  aria-label="Actual size (1:1, 100%)"
                  title="Actual size (1)"
                  className="rounded-full px-2.5 text-2sm tabular-nums"
                  onClick={() => canvasRef.current?.zoomActual()}
                >
                  1:1
                </Button>
                <div className="mx-1 h-5 w-px bg-border" aria-hidden />
                <Button
                  variant="ghost"
                  size="icon-compact"
                  aria-label="Copy image"
                  title="Copy image"
                  className="rounded-full"
                  onClick={copyImage}
                >
                  <Copy className="size-4" aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-compact"
                  aria-label="Download image"
                  title="Download image"
                  className="rounded-full"
                  onClick={download}
                >
                  <Download className="size-4" aria-hidden />
                </Button>
              </div>
            </div>
          </>
        )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </Dialog>
  );
}
