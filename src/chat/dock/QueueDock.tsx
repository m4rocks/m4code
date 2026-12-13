import { ChevronDown, Clock, Paperclip, Pencil, Send, X } from "lucide-react";
import { useState } from "react";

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

/**
 * Messages waiting for the running turn, rendered as a single compact collapsible card right above the composer.
 * Shows the queue count and next message preview when collapsed; when open, lists each queued message with
 * always-legible Send now (steer), Edit, and Remove controls plus attachment counts.
 */

const iconAction =
  "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-subtle-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40";

function QueueRow({
  threadId,
  message,
  order,
  showOrder,
  canSteer,
  steeringReason,
}: {
  threadId: string;
  message: QueuedMessage;
  order: number;
  showOrder: boolean;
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

  const trimmed = shownText(message.text, message.origin).trim();
  const attachmentCount = message.attachments.length;

  return (
    <div className="group/queued flex items-start gap-2.5 px-3 py-2 transition-colors hover:bg-row-hover/70">
      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center text-[11.5px] font-medium text-subtle-foreground tabular-nums">
        {showOrder ? order : <Clock className="size-3.5" aria-hidden />}
      </span>

      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="line-clamp-2 break-words text-[13.5px] leading-snug text-foreground/90">
          {trimmed.length > 0 ? trimmed : firstLine(message.text)}
        </span>
        {attachmentCount > 0 ? (
          <Badge
            variant="outline"
            className="h-5 w-fit gap-1 rounded-md border-panel-border bg-card px-1.5 text-[11px] font-normal text-muted-foreground"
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
            "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-panel-border bg-card px-2 text-[12px] text-muted-foreground transition-colors outline-none",
            "hover:border-ring hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
            "disabled:pointer-events-none disabled:opacity-40",
          )}
        >
          <Send className="size-3" aria-hidden />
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
}: {
  threadId: string;
  queued: QueuedMessage[];
}) {
  const queued = rawQueued.filter((message) => !isHiddenPrompt(message.text));
  const [tray, setTray] = useState({ count: queued.length, open: queued.length > 0 });
  const harness = useAppStore((state) => state.threads[threadId]?.harness ?? null);
  const harnessInfo = useAppStore((state) =>
    harness === null ? undefined : state.harnesses.find((info) => info.harness === harness),
  );
  const canSteer = (harnessInfo?.steering ?? "interruptRestart") !== "queueOnly";
  const steeringReason = harnessInfo?.steeringReason ?? null;

  // A message joining the queue opens the tray, so a queued send is never silent. Adjusted here rather than in an
  // effect: the count is what decides, and it is already known.
  if (tray.count !== queued.length) {
    setTray({ count: queued.length, open: queued.length > tray.count ? true : tray.open });
  }

  if (queued.length === 0) return null;
  const open = tray.open;

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => setTray({ count: queued.length, open: next })}
      className="w-full overflow-hidden rounded-[10px] border border-panel-border bg-card/60"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 px-3 text-left text-[12.5px] text-muted-foreground transition-colors hover:bg-row-hover/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Clock className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden />
          <span className="shrink-0 font-medium text-foreground/90 tabular-nums">{`${queued.length} queued`}</span>
          <span className="min-w-0 flex-1 truncate text-subtle-foreground">Queued for after this turn</span>
          <ChevronDown
            aria-hidden
            className={cn("size-3.5 shrink-0 text-subtle-foreground transition-transform", open && "rotate-180")}
          />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden duration-200 data-open:animate-accordion-down data-closed:animate-accordion-up">
        <div className="max-h-[210px] divide-y divide-border/50 overflow-y-auto border-t border-border/60 bg-background/80">
          {queued.map((message, index) => (
            <QueueRow
              key={message.id}
              threadId={threadId}
              message={message}
              order={index + 1}
              showOrder={queued.length > 1}
              canSteer={canSteer}
              steeringReason={steeringReason}
            />
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
