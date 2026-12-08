import { File, ImageIcon, Loader2, X } from "lucide-react";

import type { Attachment } from "@/protocol/Attachment";

import { formatBytes, isImageFile, removeAttachment } from "./attachments.logic";

/**
 * The files waiting to be sent, above the text. The strip shows what the host already stored: an id, a name and
 * a size, never the bytes, so a 40 MB screenshot costs the same as a note.
 */
export function AttachmentStrip({
  attachments,
  uploading,
  onChange,
  disabled = false,
}: {
  attachments: Attachment[];
  uploading: number;
  onChange: (next: Attachment[]) => void;
  disabled?: boolean;
}) {
  if (attachments.length === 0 && uploading === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-2 pt-2">
      {attachments.map((attachment) => (
        <div
          key={attachment.id}
          className="flex min-w-0 max-w-48 items-center gap-1.5 rounded-md border bg-muted/40 py-1 pl-1.5 pr-1 text-xs"
        >
          {isImageFile({ type: attachment.mime }) ? (
            <ImageIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
          ) : (
            <File className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
          )}
          <span className="truncate" title={attachment.name}>
            {attachment.name}
          </span>
          <span className="shrink-0 tabular-nums text-subtle-foreground">
            {formatBytes(attachment.bytes)}
          </span>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Remove ${attachment.name}`}
            onClick={() => onChange(removeAttachment(attachments, attachment.id))}
            className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-subtle-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-50"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </div>
      ))}
      {uploading > 0 ? (
        <div className="flex items-center gap-1.5 rounded-md border border-dashed px-1.5 py-1 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          <span>
            Uploading {uploading} {uploading === 1 ? "file" : "files"}
          </span>
        </div>
      ) : null}
    </div>
  );
}
