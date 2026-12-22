import { useQuery } from "@tanstack/react-query";
import { Braces, FileCode, ImageIcon, MessageSquare, MessageSquareQuote, Paperclip, X } from "lucide-react";
import { useState, type ReactNode } from "react";

import { lineLabel } from "@/composer/composer.logic";
import {
  fileReference,
  sessionReference,
  symbolReference,
  type InlineReference,
} from "@/composer/editor/references.logic";
import { cn } from "@/lib/utils";
import { api } from "@/runtime/api";

import { ImageViewer } from "./ImageViewer";

/**
 * What a message holds besides its words, drawn the same in the message box and in the sent message: a badge inside
 * the text for a file, a symbol, a session or an attachment, and a card for a quote. A new kind of inline item is one
 * more case in `badgeOf`.
 */

/**
 * An inline badge: outlined so it reads apart from the text around it on any surface (the message box, the user's
 * muted bubble), an icon or a picture, a label, and the full reference as its tooltip. With `onOpen` it is a button.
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
        "mx-px inline-flex max-w-[280px] items-center gap-1 rounded-[6px] border border-foreground/25 px-1.5 py-px align-baseline text-[13px] leading-[1.4] font-medium text-foreground select-none",
        onOpen && "cursor-pointer outline-none hover:bg-row-hover focus-visible:ring-1 focus-visible:ring-ring",
        selected && "border-ring ring-1 ring-ring/40",
      )}
    >
      <span className="flex shrink-0 items-center text-muted-foreground [&_svg]:size-[13px]">{icon}</span>
      <span className="truncate">{label}</span>
    </span>
  );
}

function fileName(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut === -1 ? path : path.slice(cut + 1);
}

function badgeOf(reference: InlineReference): { icon: ReactNode; label: string; title: string } {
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
        icon: <MessageSquare aria-hidden />,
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

/** The picture's URL, fetched once per attachment when this page holds no blob for it; null while there is none. */
export function usePicture(picture: BadgePicture | undefined): string | null {
  const attachment = picture?.preview === "" ? picture.attachment : undefined;
  const fetched = useQuery({
    queryKey: ["attachment-picture", attachment?.id],
    queryFn: async () => URL.createObjectURL((await api.downloadAttachment(attachment!.threadId, attachment!.id)).blob),
    enabled: attachment !== undefined,
    staleTime: Infinity,
    retry: false,
  });
  return picture?.preview || fetched.data || null;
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
  const badge = badgeOf(reference);
  if (src === null) return <InlineBadge {...badge} selected={selected} />;
  return (
    <>
      <InlineBadge
        {...badge}
        icon={<img src={src} alt="" className="size-[13px] rounded-[3px] object-cover" draggable={false} />}
        selected={selected}
        onOpen={() => setOpen(true)}
      />
      <ImageViewer
        open={open}
        onOpenChange={setOpen}
        src={src}
        alt={badge.title}
        className="w-auto max-w-[90vw] p-2 sm:max-w-[90vw]"
        imageClassName="max-h-[85vh] max-w-full rounded-[6px] object-contain"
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
        "group/quote relative my-1 flex gap-2 rounded-[6px] border border-border border-l-2 border-l-muted-foreground/50 bg-muted/50 py-1.5 pl-2 text-left",
        onRemove ? "pr-8" : "pr-2",
        selected && "border-ring ring-1 ring-ring/40",
      )}
    >
      <MessageSquareQuote aria-hidden className="mt-0.5 size-[15px] shrink-0 text-muted-foreground" />
      <div className="line-clamp-3 min-w-0 text-[13.5px] leading-[1.5] whitespace-pre-wrap text-foreground/90 [&_p]:m-0 [&_p]:leading-[1.5]">
        {children}
      </div>
      {onRemove ? (
        <button
          type="button"
          aria-label="Remove the citation"
          onClick={onRemove}
          className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X aria-hidden className="size-[13px]" />
        </button>
      ) : null}
    </div>
  );
}
