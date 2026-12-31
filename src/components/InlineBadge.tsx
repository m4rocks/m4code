import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Braces, FileCode, ImageIcon, MessageSquare, MessageSquareQuote, Paperclip, X } from "lucide-react";
import { useState, type ReactNode } from "react";

import { lineLabel } from "@/composer/composer.logic";
import {
  fileReference,
  sessionReference,
  symbolReference,
  type InlineReference,
} from "@/composer/editor/references.logic";
import { isHarness } from "@/lib/harness";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";

import { HarnessLogo } from "./HarnessLogo";
import { ImageViewer } from "./ImageViewer";

/**
 * What a message holds besides its words, drawn the same in the message box and in the sent message: a badge inside
 * the text for a file, a symbol, a session or an attachment, and a card for a quote. A new kind of inline item is one
 * more case in `badgeOf`.
 */

/** A session's harness mark, or the generic square when the session is missing or carries an unknown harness. */
export function SessionIcon({
  harness,
  size = 14,
  className,
  fallbackClassName,
}: {
  harness: unknown;
  size?: number;
  className?: string;
  fallbackClassName?: string;
}) {
  if (typeof harness !== "string" || !isHarness(harness)) {
    return <MessageSquare aria-hidden className={fallbackClassName} />;
  }
  return <HarnessLogo harness={harness} size={size} className={className} />;
}

/**
 * An inline badge: drawn as a standard link in the text around it (the message box, the user's muted bubble), an icon
 * or a picture, a label, and the full reference as its tooltip. With `onOpen` it is a button. The underline sits on the
 * label so the mark beside it stays clean.
 */
export function InlineBadge({
  icon,
  label,
  title,
  selected = false,
  onOpen,
}: {
  icon: ReactNode;
  label: string;
  title: string;
  selected?: boolean;
  onOpen?: () => void;
}) {
  const match = label.length > 12 ? /^(\s*\S{1,12})([\s\S]*)$/.exec(label) : null;
  const first = match ? match[1] : label;
  const rest = match ? match[2] : "";
  return (
    <span
      title={title}
      role={onOpen ? "button" : undefined}
      data-touch="off"
      tabIndex={onOpen ? 0 : undefined}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (onOpen && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onOpen();
        }
      }}
      className={cn(
        "inline text-foreground",
        onOpen &&
          "cursor-pointer outline-none hover:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring",
        selected && "rounded-xs bg-accent/60 ring-1 ring-ring/40",
      )}
    >
      <span className="whitespace-nowrap">
        <span className="mr-1 inline-flex items-center align-[-0.12em] [&_svg]:size-[0.95em]">
          {icon}
        </span>
        <span className="underline underline-offset-2">{first}</span>
      </span>
      {rest ? <span className="underline underline-offset-2">{rest}</span> : null}
    </span>
  );
}

function fileName(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut === -1 ? path : path.slice(cut + 1);
}

function badgeOf(reference: InlineReference, harness?: Harness): { icon: ReactNode; label: string; title: string } {
  switch (reference.kind) {
    case "file": {
      const at = lineLabel(reference.line, reference.endLine);
      return {
        icon: <FileCode aria-hidden />,
        label: at === "" ? fileName(reference.path) : `${fileName(reference.path)}:${at}`,
        title: fileReference(reference.path, reference.line, reference.endLine),
      };
    }
    case "symbol":
      return {
        icon: <Braces aria-hidden />,
        label: reference.name,
        title: symbolReference(reference.path, reference.line, reference.name),
      };
    case "session":
      return {
        icon: <SessionIcon harness={harness} size={14} />,
        label: reference.title,
        title: sessionReference(reference.id, reference.title, reference.device),
      };
    case "attachment":
      return {
        icon: reference.mime.startsWith("image/") ? <ImageIcon aria-hidden /> : <Paperclip aria-hidden />,
        label: reference.index === null ? reference.name : `Image ${reference.index}`,
        title: reference.name,
      };
  }
}

/** Where an image badge gets its picture: a blob this page holds, else the attachment fetched from a session's host. */
export interface BadgePicture {
  preview: string;
  attachment?: { threadId: string; id: string };
}

const blobUrls = new WeakMap<Blob, string>();
const observedClients = new WeakSet<QueryClient>();

function observePictureCache(client: QueryClient): void {
  if (observedClients.has(client)) return;
  observedClients.add(client);
  client.getQueryCache().subscribe((event) => {
    if (event.type !== "removed" || event.query.queryKey[0] !== "attachment-picture") return;
    const data = event.query.state.data;
    if (!(data instanceof Blob)) return;
    const url = blobUrls.get(data);
    if (url !== undefined) {
      URL.revokeObjectURL(url);
      blobUrls.delete(data);
    }
  });
}

function urlForBlob(blob: Blob): string {
  const existing = blobUrls.get(blob);
  if (existing !== undefined) return existing;
  const created = URL.createObjectURL(blob);
  blobUrls.set(blob, created);
  return created;
}

/**
 * The picture's URL, fetched once per attachment when this page holds no blob for it; null while there is none.
 * The query caches the blob and one object URL per blob is reused across consumers (so collapsing/expanding a queue
 * swaps seamlessly), then revoked automatically when the query is evicted from the cache.
 */
export function usePicture(picture: BadgePicture | undefined): string | null {
  const client = useQueryClient();
  observePictureCache(client);
  const attachment = picture?.preview === "" ? picture.attachment : undefined;
  const fetched = useQuery({
    queryKey: ["attachment-picture", attachment?.threadId, attachment?.id],
    queryFn: async () => (await api.downloadAttachment(attachment!.threadId, attachment!.id)).blob,
    enabled: attachment !== undefined,
    staleTime: Infinity,
    retry: false,
  });
  const blob = attachment !== undefined ? fetched.data : undefined;
  const url = blob !== undefined ? urlForBlob(blob) : null;
  return picture?.preview || url;
}

/**
 * One inline item as a badge. An image with a picture shows it small in place of the icon, and opens it whole on a
 * click.
 */
export function ReferenceBadge({
  reference,
  selected,
  picture,
}: {
  reference: InlineReference;
  selected?: boolean;
  picture?: BadgePicture;
}) {
  const [open, setOpen] = useState(false);
  const src = usePicture(picture);
  const harness = useAppStore((state) => {
    if (reference.kind !== "session") return undefined;
    const candidate = state.threads[reference.id]?.harness;
    return isHarness(candidate) ? candidate : undefined;
  });
  const badge = badgeOf(reference, harness);
  if (src === null) return <InlineBadge {...badge} selected={selected} />;
  return (
    <>
      <InlineBadge
        {...badge}
        icon={<img src={src} alt="" className="size-[0.95em] rounded-xs object-cover" draggable={false} />}
        selected={selected}
        onOpen={() => setOpen(true)}
      />
      <ImageViewer
        open={open}
        onOpenChange={setOpen}
        src={src}
        alt={badge.title}
      />
    </>
  );
}

/** A quoted message or question: the quote, clipped to a few lines, with the whole of it on hover. */
export function QuoteCard({
  children,
  title,
  selected = false,
  onRemove,
}: {
  children: ReactNode;
  title?: string;
  selected?: boolean;
  onRemove?: () => void;
}) {
  return (
    <div
      title={title}
      className={cn(
        "group/quote relative my-1 flex gap-2 rounded-sm border border-border border-l-2 border-l-muted-foreground/50 bg-muted/50 py-1.5 pl-2 text-left",
        onRemove ? "pr-8" : "pr-2",
        selected && "border-ring ring-1 ring-ring/40",
      )}
    >
      <MessageSquareQuote aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="line-clamp-3 min-w-0 text-sm leading-[1.5] whitespace-pre-wrap text-foreground/90 [&_p]:m-0 [&_p]:leading-[1.5]">
        {children}
      </div>
      {onRemove ? (
        <button
          type="button"
          aria-label="Remove the citation"
          onClick={onRemove}
          className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X aria-hidden className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}
