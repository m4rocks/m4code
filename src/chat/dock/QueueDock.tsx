import { Check, Clock, Pencil, Send, X } from "lucide-react";
import { useRef, useState } from "react";

import type { QueuedMessage } from "@/protocol/QueuedMessage";
import { api } from "@/runtime/api";
import { useAppStore, patchThreadStateOptimistic } from "@/runtime/store";

import { notifyFailure, sendQueuedNow } from "../actions";
import { firstLine } from "../markdown/markdown.logic";
import { DockChip } from "../parts";

/**
 * Messages waiting for the running turn, ported from the old app's queue dock: one "2 queued" chip above the
 * message box, and a tray of rows with Send now / Edit / Remove. The tray opens itself when a message joins the
 * queue so a send that was queued is never silent, and closes on the chip.
 */

const rowAction =
  "flex size-[20px] shrink-0 items-center justify-center rounded-[5px] text-subtle-foreground opacity-0 transition-opacity outline-none group-hover/queued:opacity-100 focus-visible:opacity-100 hover:text-foreground";

function QueueRow({
  threadId,
  message,
  editing,
  canSteer,
  steeringReason,
  onEdit,
}: {
  threadId: string;
  message: QueuedMessage;
  editing: boolean;
  canSteer: boolean;
  steeringReason: string | null;
  onEdit: (id: string | null) => void;
}) {
  const editor = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const text = (editor.current?.value ?? message.text).trim();
    if (text.length === 0 || text === message.text) {
      onEdit(null);
      return;
    }
    const rollback = patchThreadStateOptimistic(threadId, (state) => ({
      ...state,
      queued: state.queued.map((item) => (item.id === message.id ? { ...item, text } : item)),
    }));
    onEdit(null);
    setBusy(true);
    try {
      await api.editQueued(threadId, message.id, text);
    } catch (error) {
      rollback?.();
      notifyFailure("Could not edit the queued message", error);
    } finally {
      setBusy(false);
    }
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

  if (editing) {
    return (
      <div className="flex flex-col gap-[4px] rounded-[5px] bg-accent px-[8px] py-[4px]">
        <textarea
          ref={editor}
          defaultValue={message.text}
          rows={2}
          autoFocus
          aria-label="Edit the queued message"
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void save();
            }
            if (event.key === "Escape") {
              event.preventDefault();
              onEdit(null);
            }
          }}
          className="w-full resize-none bg-transparent text-[13.5px] leading-[1.5] text-foreground outline-none"
        />
        <div className="flex items-center justify-end gap-[2px]">
          <button
            type="button"
            aria-label="Discard the edit"
            title="Discard the edit"
            onClick={() => onEdit(null)}
            className={rowAction}
          >
            <X className="size-[13.5px]" aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Save the queued message"
            title="Save"
            disabled={busy}
            onClick={() => void save()}
            className={rowAction}
          >
            <Check className="size-[13.5px]" aria-hidden />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="group/queued flex h-[26px] items-center gap-[8px] rounded-[5px] px-[8px] hover:bg-row-hover">
      <span className="flex w-[14px] shrink-0 justify-center text-muted-foreground">
        <Clock className="size-[13px]" aria-hidden />
      </span>
      <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[13.5px] text-muted-foreground">
        {firstLine(message.text)}
      </span>
      <span className="flex shrink-0 items-center gap-[2px]">
        <button
          type="button"
          aria-label="Send the queued message now"
          title={canSteer ? "Send now" : (steeringReason ?? "Steering is unavailable for this harness")}
          disabled={busy || !canSteer}
          onClick={() => void sendQueuedNow(threadId, message.id, message.text, message.attachments)}
          className={rowAction}
        >
          <Send className="size-[13.5px]" aria-hidden />
        </button>
        <button
          type="button"
          aria-label="Edit the queued message"
          title="Edit"
          disabled={busy}
          onClick={() => onEdit(message.id)}
          className={rowAction}
        >
          <Pencil className="size-[13.5px]" aria-hidden />
        </button>
        <button
          type="button"
          aria-label="Remove the queued message"
          title="Remove"
          disabled={busy}
          onClick={() => void remove()}
          className={rowAction}
        >
          <X className="size-[13.5px]" aria-hidden />
        </button>
      </span>
    </div>
  );
}

export function QueueDock({
  threadId,
  queued,
}: {
  threadId: string;
  queued: QueuedMessage[];
}) {
  const [tray, setTray] = useState({ count: queued.length, open: queued.length > 0 });
  const [editing, setEditing] = useState<string | null>(null);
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
    <div className="flex w-full flex-col gap-[6px]">
      <div className="flex flex-wrap items-center gap-[6px]">
        <DockChip
          lead={<Clock className="size-[13px]" aria-hidden />}
          open={open}
          onClick={() => setTray({ count: queued.length, open: !open })}
        >
          {`${queued.length} queued`}
        </DockChip>
      </div>
      {open ? (
        <div className="flex max-h-[200px] w-full flex-col overflow-y-auto rounded-[6px] border border-panel-border bg-background p-[4px] text-[13.5px]">
          <div className="px-[8px] pt-[3px] pb-[1px] text-[12px] text-subtle-foreground">
            Queued for after this turn
          </div>
          {queued.map((message) => (
            <QueueRow
              key={message.id}
              threadId={threadId}
              message={message}
              editing={editing === message.id}
              canSteer={canSteer}
              steeringReason={steeringReason}
              onEdit={setEditing}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
