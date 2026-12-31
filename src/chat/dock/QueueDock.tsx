import { ArrowLeftRight, ChevronDown, ImageIcon, ListOrdered, Paperclip, Pencil, Send, X } from "lucide-react";
import { memo, useMemo, useState } from "react";

import { ImageViewer } from "@/components/ImageViewer";
import { usePicture } from "@/components/InlineBadge";
import { parseReferences } from "@/composer/editor/references.logic";
import { cn } from "@/lib/utils";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import { useAppStore } from "@/runtime/store";
import { Badge } from "@/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";

import { editQueuedInComposer, removeQueued, sendQueuedNow } from "../actions";
import { firstLine, plural } from "../markdown/markdown.logic";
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
  if (compact) return <span className="grid size-5 shrink-0 place-items-center rounded-xs">{image}</span>;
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
          open
          onOpenChange={setOpen}
          src={src}
          alt={name}
          filename={name}
        />
      ) : null}
    </>
  );
}

const iconAction =
  "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-subtle-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40";

const QueueRow = memo(function QueueRow({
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

  const run = async (work: Promise<unknown>) => {
    setBusy(true);
    try {
      await work;
    } finally {
      setBusy(false);
    }
  };

  const target = message.handoff?.harness;
  const targetName = useAppStore((state) => state.harnesses.find((info) => info.harness === target)?.name ?? target);
  // One for another agent does not join the running turn: it ends it, and the session moves.
  const canSend = canSteer || target !== undefined;

  const { text, images } = useMemo(() => queueContent(message), [message]);
  const attachmentCount = message.attachments.length - images.length;

  return (
    <div className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-row-hover/70">
      <span className="flex size-5 rounded-md bg-secondary shrink-0 items-center justify-center text-xs font-medium text-subtle-foreground tabular-nums">
        {order}
      </span>

      {images.length === 1 ? <QueueImage threadId={threadId} {...images[0]!} /> : null}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {text ? (
          <span className="line-clamp-3 whitespace-pre-wrap break-words text-sm leading-snug text-foreground/90">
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
            className="h-5 w-fit gap-1 rounded-md bg-secondary px-1.5 text-xs font-normal text-muted-foreground"
          >
            <Paperclip className="size-2.5" aria-hidden />
            {plural(attachmentCount, "attachment")}
          </Badge>
        ) : null}
        {targetName !== undefined ? (
          <Badge
            variant="secondary"
            className="h-5 w-fit gap-1 rounded-md bg-secondary px-1.5 text-xs font-normal text-muted-foreground"
          >
            <ArrowLeftRight className="size-2.5" aria-hidden />
            Hands off to {targetName}
          </Badge>
        ) : null}
      </div>

      <span className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          aria-label="Send the queued message now"
          title={canSend ? "Send now" : (steeringReason ?? "Steering is unavailable for this agent")}
          disabled={busy || !canSend}
          onClick={() => void sendQueuedNow(threadId, message)}
          className={cn(iconAction, "w-auto gap-1 bg-secondary px-2 text-xs text-muted-foreground")}
        >
          <Send className="size-3.5" aria-hidden />
          <span className="hidden sm:inline">Send now</span>
        </button>
        <button
          type="button"
          aria-label="Edit the queued message"
          title="Edit in the message box"
          disabled={busy}
          onClick={() => void run(editQueuedInComposer(threadId, message))}
          className={iconAction}
        >
          <Pencil className="size-3.5" aria-hidden />
        </button>
        <button
          type="button"
          aria-label="Remove the queued message"
          title="Remove"
          disabled={busy}
          onClick={() => void run(removeQueued(threadId, message.id))}
          className={cn(iconAction, "hover:text-destructive")}
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </span>
    </div>
  );
});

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
  const ids = queued.map((message) => message.id).join();
  // The rows on screen: the queue as it stands, plus the rows that just left, which keep their place until their close
  // has played. Adjusted during render, like the tray count.
  const [held, setHeld] = useState({ ids, rows: queued, entering: new Set<string>() });
  const harnessInfo = useAppStore((state) => state.harnesses.find((info) => info.harness === state.threads[threadId]?.harness));
  const canSteer = !running || harnessInfo?.steering !== "queueOnly";
  const steeringReason = harnessInfo?.steeringReason ?? null;

  // A message joining the queue opens the tray, so a queued send is never silent. Adjusted here rather than in an
  // effect: the count is what decides, and it is already known.
  if (tray.count !== queued.length) {
    setTray({ count: queued.length, open: queued.length > tray.count || tray.open });
  }

  if (queued.length === 0) {
    if (held.ids !== ids || held.rows.length > 0 || held.entering.size > 0) {
      setHeld({ ids, rows: [], entering: new Set() });
    }
    return null;
  }

  if (held.ids !== ids) {
    const rows = [...queued];
    held.rows.forEach((row, at) => {
      if (rows.some(({ id }) => id === row.id)) return;
      const before = held.rows[at - 1]?.id;
      rows.splice(rows.findIndex(({ id }) => id === before) + 1, 0, row);
    });
    // One that joins an open tray grows in; a closed one opens over it, whole.
    const joined = tray.open ? queued.filter((message) => !held.rows.some(({ id }) => id === message.id)) : [];
    setHeld({ ids, rows, entering: new Set([...held.entering, ...joined.map(({ id }) => id)]) });
  }

  const open = tray.open;
  const preview = open ? null : queueContent(queued[0]!);
  const byId = new Map(queued.map((message) => [message.id, message]));
  const order = new Map(queued.map((message, index) => [message.id, index + 1]));

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => setTray({ count: queued.length, open: next })}
      className="w-full overflow-hidden rounded-xl border border-border/60 bg-card"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex h-9 w-full min-w-0 cursor-pointer items-center gap-2 px-3 text-left text-2sm text-muted-foreground transition-colors hover:bg-row-hover/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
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
        <div className="scroll-thumb mx-1 max-h-[min(24dvh,210px)] overflow-y-auto border-t border-border/50 py-1">
          {held.rows.map((row, index) => {
            const message = byId.get(row.id);
            const leaving = message === undefined;
            return (
              <div
                key={row.id}
                data-queue-row={row.id}
                inert={leaving || undefined}
                className={cn(
                  held.entering.has(row.id) && "grid animate-shelf-open *:min-h-0 *:overflow-hidden",
                  leaving && "grid animate-shelf-close [animation-fill-mode:forwards] *:min-h-0 *:overflow-hidden",
                )}
                onAnimationEnd={({ animationName }) => {
                  const left = animationName === "shelf-close" && !byId.has(row.id);
                  if (!left && animationName !== "shelf-open") return;
                  setHeld((current) => ({
                    ...current,
                    rows: left ? current.rows.filter(({ id }) => id !== row.id) : current.rows,
                    entering: new Set([...current.entering].filter((id) => id !== row.id)),
                  }));
                }}
              >
                {leaving ? (
                  <div className="animate-out fade-out slide-out-to-bottom-1 duration-150">
                    <QueueRow
                      threadId={threadId}
                      message={row}
                      order={index + 1}
                      canSteer={canSteer}
                      steeringReason={steeringReason}
                    />
                  </div>
                ) : (
                  <QueueRow
                    threadId={threadId}
                    message={message}
                    order={order.get(message.id)!}
                    canSteer={canSteer}
                    steeringReason={steeringReason}
                  />
                )}
              </div>
            );
          })}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
