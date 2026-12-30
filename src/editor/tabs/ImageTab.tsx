import { Check, Copy, Expand, Minus, Plus } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { ImageCanvas, type ImageCanvasHandle } from "@/components/ImageCanvas";
import { ImageViewer } from "@/components/ImageViewer";
import { useImageFile } from "@/hooks/useImageFile";
import { copyImageToClipboard } from "@/lib/copyImage";
import { Button } from "@/ui/button";

import { basename, formatBytes, tabKey } from "../editor.logic";
import { useEditor, type EditorTab } from "../editorStore";
import { useFileChanged } from "../useFileChanged";

type File = Extract<EditorTab, { kind: "file" }>;

export function ImageTab({ tab, children }: { tab: File; children: ReactNode }) {
  const [source, setSource] = useState(false);
  const svg = /\.svg$/i.test(tab.path);
  return (
    <div className="flex h-full flex-col">
      {svg && (
        <div className="flex justify-end border-b border-panel-border px-2 py-1">
          <Button size="xs" variant="ghost" onClick={() => setSource(!source)}>
            {source ? "Preview" : "Edit SVG"}
          </Button>
        </div>
      )}
      <div className="min-h-0 flex-1">
        {source ? children : <ImagePreview tab={tab} />}
      </div>
    </div>
  );
}

function ImagePreview({ tab }: { tab: File }) {
  const draft = useEditor((state) => state.drafts[tabKey(tab)]);
  const revision = useFileChanged(tab.path, tab.hostId);
  const file = useImageFile(tab.path, tab.hostId, revision, draft);
  const [open, setOpen] = useState(false);
  const [dimensions, setDimensions] = useState("");
  const [broken, setBroken] = useState<string | null>(null);
  const [zoom, setZoom] = useState({ scale: 1, actualRatio: 1 });
  const [copied, setCopied] = useState(false);
  const canvasRef = useRef<ImageCanvasHandle>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const name = basename(tab.path);
  const percent = Math.round((zoom.scale / (zoom.actualRatio || 1)) * 100);

  useEffect(() => () => {
    if (copiedTimer.current !== null) clearTimeout(copiedTimer.current);
  }, []);

  if (!file?.url || broken === file.url) {
    return (
      <div className="grid h-full place-items-center px-6 text-center text-xs break-all text-muted-foreground">
        {file === null ? "Loading image…" : file.error ?? "This image could not be decoded."}
      </div>
    );
  }

  const url = file.url;

  const copy = () => {
    void copyImageToClipboard(url).then((ok) => {
      if (copiedTimer.current !== null) clearTimeout(copiedTimer.current);
      if (!ok) {
        setCopied(false);
        toast.error("Couldn't copy image");
        return;
      }
      setCopied(true);
      copiedTimer.current = setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1">
        <ImageCanvas
          src={url}
          alt={name}
          filename={name}
          checkerboard
          canvasRef={canvasRef}
          onScaleChange={(scale, actualRatio) => setZoom({ scale, actualRatio })}
          onLoadDimensions={(w, h) => setDimensions(`${w} × ${h}`)}
          onError={() => setBroken(url)}
          className="size-full p-4"
        />
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-panel-border px-3 py-1 text-xs text-muted-foreground tabular-nums">
        <span>{dimensions}</span>
        <span>{formatBytes(file.size)}</span>
        <div className="ml-auto flex items-center gap-1">
          <Button
            size="icon-compact"
            variant="ghost"
            aria-label="Zoom out"
            title="Zoom out"
            onClick={() => canvasRef.current?.zoomOut()}
          >
            <Minus />
          </Button>
          {zoom.scale > 1.01 ? (
            <>
              <span className="px-1">{percent}%</span>
              <Button size="compact" variant="ghost" onClick={() => canvasRef.current?.resetZoom()}>
                Fit
              </Button>
            </>
          ) : (
            <Button size="compact" variant="ghost" onClick={() => canvasRef.current?.zoomActual()}>
              100%
            </Button>
          )}
          <Button
            size="icon-compact"
            variant="ghost"
            aria-label="Zoom in"
            title="Zoom in"
            onClick={() => canvasRef.current?.zoomIn()}
          >
            <Plus />
          </Button>
          <Button
            size="icon-compact"
            variant="ghost"
            aria-label="Copy image"
            title={copied ? "Copied" : "Copy image"}
            onClick={copy}
          >
            {copied ? <Check /> : <Copy />}
          </Button>
          <Button
            size="icon-compact"
            variant="ghost"
            aria-label="Expand image"
            title="Expand image"
            onClick={() => setOpen(true)}
          >
            <Expand />
          </Button>
        </div>
      </div>
      <ImageViewer open={open} onOpenChange={setOpen} src={url} alt={name} filename={name} />
    </div>
  );
}
