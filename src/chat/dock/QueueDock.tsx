import { ChevronDown, ImageIcon, ListOrdered, Paperclip, Pencil, Send, X } from "lucide-react";
import { useState } from "react";

import { ImageViewer } from "@/components/ImageViewer";
import { usePicture } from "@/components/InlineBadge";
import { parseReferences } from "@/composer/editor/references.logic";
import { cn } from "@/lib/utils";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import { api } from "@/runtime/api";
import { useAppStore, patchThreadStateOptimistic } from "@/runtime/store";
import { Badge } from "@/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";

import { editQueuedInComposer, notifyFailure, sendQueuedNow } from "../actions";
import { firstLine } from "../markdown/markdown.logic";
import { shownText } from "../message/retry.logic";
import { isHiddenPrompt } from "../timeline/report.logic";

// MessageEditor serializes the attachment IDs in document order, including non-image
// files. Use the queued IDs so previews also work on a different device.
function queueContent(message: QueuedMessage) {
  const text = shownText(message.text, message.origin).trim();
  const images: { id: string; name: string }[] = [];
  if (!message.attachments.length) return { text, images };
  let at = 0;
  const parts = parseReferences(text, { attachmentsOnly: true });
  const caption = parts.map((part) => {
    if (typeof part === "string") return part;
    if (part.kind !== "attachment") return "";
    const id = message.attachments[at++];
    if (!id || !part.mime.startsWith("image/")) return part.name;
    images.push({ id, name: part.name });
    return "";
  }).join("").trim();
  return { text: caption, images };
}

function QueueImage({ threadId, id, name, compact = false }: {
  threadId: string;
  id: string;
  name: string;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const src = usePicture({ preview: "", attachment: { threadId, id } });
  const image = src ? (
    <img src={src} alt={name} className="size-full rounded-[inherit] object-cover" />
  ) : (
    <ImageIcon className="size-4" aria-label={name} />
  );
  if (compact) return <span className="grid size-5 shrink-0 place-items-center rounded">{image}</span>;
  return (
    <>
      <button
        type="button"
        className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-lg bg-secondary ring-1 ring-border hover:ring-ring"
        aria-label={`Preview ${name}`}
        disabled={!src}
        onClick={() => setOpen(true)}
      >
        {image}
      </button>
      {open && src ? (
        <ImageViewer
          open={open}
          onOpenChange={setOpen}
          src={src}
          alt={name}
          className="w-auto max-w-[90vw] p-2 sm:max-w-[90vw]"
          imageClassName="max-h-[85vh] max-w-full rounded-[6px] object-contain"
        />
      ) : null}
    </>
  );
}

const iconAction =
  "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-subtle-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40";

function QueueRow({
  threadId,
  message,
  order,
  canSteer,
  steeringReason,
}: {
  threadId: string;
  message: QueuedMessage;
  order: number;
  canSteer: boolean;
  steeringReason: string | null;
}) {
  const [busy, setBusy] = useState(false);

  const edit = async () => {
    setBusy(true);
    await editQueuedInComposer(threadId, message);
    setBusy(false);
  };

  const remove = async () => {
    const rollback = patchThreadStateOptimistic(threadId, (state) => ({
      ...state,
      queued: state.queued.filter((item) => item.id !== message.id),
    }));
    setBusy(true);
    try {
      await api.removeQueued(threadId, message.id);
    } catch (error) {
      rollback?.();
      notifyFailure("Could not remove the queued message", error);
      setBusy(false);
    }
  };

  const { text, images } = queueContent(message);
  const attachmentCount = message.attachments.length - images.length;

  return (
    <div className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-row-hover/70 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1">
      <span className="flex size-5 rounded-md bg-secondary shrink-0 items-center justify-center text-[11.5px] font-medium text-subtle-foreground tabular-nums">
        {order}
      </span>

      {images.length === 1 ? <QueueImage threadId={threadId} {...images[0]!} /> : null}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {text ? (
          <span className="line-clamp-3 whitespace-pre-wrap break-words text-[13.5px] leading-snug text-foreground/90">
            {text}
          </span>
        ) : null}
        {images.length > 1 ? (
          <div className="flex flex-wrap gap-2 py-1">
            {images.map((image, index) => <QueueImage key={index} threadId={threadId} {...image} />)}
          </div>
        ) : null}
        {attachmentCount > 0 ? (
          <Badge
            variant="secondary"
            className="h-5 w-fit gap-1 rounded-md bg-secondary px-1.5 text-[11px] font-normal text-muted-foreground"
          >
            <Paperclip className="size-2.5" aria-hidden />
            {`${attachmentCount} ${attachmentCount === 1 ? "attachment" : "attachments"}`}
          </Badge>
        ) : null}
      </div>

      <span className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          aria-label="Send the queued message now"
          title={canSteer ? "Send now" : (steeringReason ?? "Steering is unavailable for this harness")}
          disabled={busy || !canSteer}
          onClick={() => void sendQueuedNow(threadId, message)}
          className={cn(
            "inline-flex h-6 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-md bg-secondary px-2 text-[12px] text-muted-foreground transition-colors outline-none",
            "hover:border-ring hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
            "disabled:pointer-events-none disabled:opacity-40",
          )}
        >
          <Send className="size-3.5" aria-hidden />
          <span className="hidden sm:inline">Send now</span>
        </button>
        <button
          type="button"
          aria-label="Edit the queued message"
          title="Edit in the message box"
          disabled={busy}
          onClick={() => void edit()}
          className={iconAction}
        >
          <Pencil className="size-3.5" aria-hidden />
        </button>
        <button
          type="button"
          aria-label="Remove the queued message"
          title="Remove"
          disabled={busy}
          onClick={() => void remove()}
          className={cn(iconAction, "hover:text-destructive")}
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </span>
    </div>
  );
}

export function QueueDock({
  threadId,
  queued: rawQueued,
  running,
}: {
  threadId: string;
  queued: QueuedMessage[];
  running: boolean;
}) {
  const queued = rawQueued.filter((message) => !isHiddenPrompt(message.text));
  const [tray, setTray] = useState({ count: queued.length, open: queued.length > 0 });
  const harness = useAppStore((state) => state.threads[threadId]?.harness ?? null);
  const harnessInfo = useAppStore((state) =>
    harness === null ? undefined : state.harnesses.find((info) => info.harness === harness),
  );
  const canSteer = !running || harnessInfo?.steering !== "queueOnly";
  const steeringReason = harnessInfo?.steeringReason ?? null;

  // A message joining the queue opens the tray, so a queued send is never silent. Adjusted here rather than in an
  // effect: the count is what decides, and it is already known.
  if (tray.count !== queued.length) {
    setTray({ count: queued.length, open: queued.length > tray.count ? true : tray.open });
  }

  if (queued.length === 0) return null;
  const open = tray.open;
  const next = queued[0]!;
  const preview = open ? null : queueContent(next);

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => setTray({ count: queued.length, open: next })}
      className="w-full overflow-hidden rounded-xl border border-border/60 bg-card"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex h-9 w-full min-w-0 cursor-pointer items-center gap-2 px-3 text-left text-[12.5px] text-muted-foreground transition-colors hover:bg-row-hover/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <ListOrdered className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden />
          <span className="shrink-0 font-medium text-foreground/90 tabular-nums">Up next</span>
          <span className="rounded-md bg-secondary px-1.5 text-xs tabular-nums" aria-label={`${queued.length} queued`}>
            {queued.length}
          </span>
          {preview?.images[0] ? <QueueImage threadId={threadId} {...preview.images[0]} compact /> : null}
          <span className="min-w-0 flex-1 truncate text-subtle-foreground">
            {preview ? firstLine(preview.text) || preview.images[0]?.name || "Attachment" : "After this turn"}
          </span>
          <ChevronDown
            aria-hidden
            className={cn("size-3.5 shrink-0 text-subtle-foreground transition-transform", open && "rotate-180")}
          />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden duration-200 data-open:animate-accordion-down data-closed:animate-accordion-up">
        <div className="scroll-thin mx-1 max-h-[min(24dvh,210px)] overflow-y-auto border-t border-border/50 py-1">
          {queued.map((message, index) => (
            <QueueRow
              key={message.id}
              threadId={threadId}
              message={message}
              order={index + 1}
              canSteer={canSteer}
              steeringReason={steeringReason}
            />
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
