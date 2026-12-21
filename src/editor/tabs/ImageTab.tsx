import { Expand } from "lucide-react";
import { useState, type ReactNode } from "react";

import { ImageViewer } from "@/components/ImageViewer";
import { useImageFile } from "@/hooks/useImageFile";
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
  const [actual, setActual] = useState(false);
  const [open, setOpen] = useState(false);
  const [dimensions, setDimensions] = useState("");
  const [broken, setBroken] = useState<string | null>(null);
  const name = basename(tab.path);

  if (!file?.url || broken === file.url) {
    return (
      <div className="grid h-full place-items-center px-6 text-center text-xs break-all text-muted-foreground">
        {file === null ? "Loading image…" : file.error ?? "This image could not be decoded."}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex min-h-0 flex-1 overflow-auto p-3">
        <button
          type="button"
          aria-label={actual ? "Fit image to pane" : "Show actual size"}
          className={actual ? "m-auto shrink-0 cursor-zoom-out" : "flex size-full cursor-zoom-in items-center justify-center"}
          onClick={() => setActual(!actual)}
        >
          <img
            src={file.url}
            alt={name}
            className={actual ? "max-w-none" : "max-h-full max-w-full object-contain"}
            onLoad={({ currentTarget }) => setDimensions(`${currentTarget.naturalWidth} × ${currentTarget.naturalHeight}`)}
            onError={() => setBroken(file.url)}
          />
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-panel-border px-3 py-1 text-xs text-muted-foreground tabular-nums">
        <span>{dimensions}</span>
        <span>{formatBytes(file.size)}</span>
        <Button size="xs" variant="ghost" className="ml-auto" onClick={() => setActual(!actual)}>
          {actual ? "Fit" : "100%"}
        </Button>
        <Button size="icon-xs" variant="ghost" aria-label="Expand image" onClick={() => setOpen(true)}>
          <Expand />
        </Button>
      </div>
      <ImageViewer
        open={open}
        onOpenChange={setOpen}
        src={file.url}
        alt={name}
        className="w-auto max-w-[95vw] p-2 sm:max-w-[95vw]"
        imageClassName="max-h-[90vh] max-w-full object-contain"
      />
    </div>
  );
}
