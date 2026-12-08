import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, LoaderCircle, MessagesSquare } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { Entry } from "@/protocol/Entry";
import type { PendingRequest } from "@/protocol/PendingRequest";
import type { ThreadState } from "@/protocol/ThreadState";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";

import { PendingRequestRow } from "./PendingRequests";
import { formatElapsed, statusIsBusy } from "./format.logic";
import { buildTimeline, userPromptText, type TimelineRow } from "./timeline.logic";
import {
  AgentMessageRow,
  BoundaryRow,
  CheckpointRow,
  NoticeRow,
  UserMessageRow,
} from "./TimelineRows";
import { useElapsed } from "./useElapsed";
import { WorkGroupRow } from "./WorkGroupRow";

/**
 * The conversation, virtualized so a long session stays smooth. It pins itself to the end while a turn streams
 * and offers a jump button once the reader scrolls away, the way a chat window is expected to behave.
 */

const EMPTY_ENTRIES: Entry[] = [];

type TimelineItem =
  | { kind: "row"; key: string; row: TimelineRow }
  | { kind: "request"; key: string; request: PendingRequest }
  | { kind: "working"; key: string };

function itemsFor(entries: Entry[], state: ThreadState | null, busy: boolean): TimelineItem[] {
  const rows = buildTimeline(entries, state?.checkpoints ?? []);
  const items: TimelineItem[] = rows.map((row) => ({ kind: "row", key: row.key, row }));
  for (const request of state?.pending ?? []) {
    items.push({ kind: "request", key: `request-${request.id}`, request });
  }
  if (busy) items.push({ kind: "working", key: "working" });
  return items;
}

/** The last conversational row, when it is a work group: that group opens itself while the turn runs. */
function lastWorkKey(items: TimelineItem[]): string | null {
  for (let at = items.length - 1; at >= 0; at -= 1) {
    const item = items[at];
    if (item.kind !== "row") continue;
    return item.row.kind === "work" ? item.row.key : null;
  }
  return null;
}

function WorkingRow({ startedAt }: { startedAt: number | null }) {
  const elapsed = useElapsed(startedAt);
  return (
    <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground" aria-live="polite">
      <LoaderCircle className="size-3 animate-spin" aria-hidden />
      <span>Working…</span>
      {elapsed === null ? null : (
        <span className="font-mono text-subtle-foreground tabular-nums">
          {formatElapsed(elapsed)}
        </span>
      )}
    </div>
  );
}

function RowView({
  threadId,
  item,
  entries,
  state,
  liveKey,
  expanded,
  onToggle,
}: {
  threadId: string;
  item: TimelineItem;
  entries: Entry[];
  state: ThreadState | null;
  liveKey: string | null;
  expanded: Record<string, boolean>;
  onToggle: (key: string, open: boolean) => void;
}) {
  if (item.kind === "request") {
    return <PendingRequestRow threadId={threadId} request={item.request} />;
  }
  if (item.kind === "working") {
    return <WorkingRow startedAt={state?.turnStartedAt ?? null} />;
  }

  const row = item.row;
  switch (row.kind) {
    case "user":
      return (
        <UserMessageRow threadId={threadId} row={row} checkpoints={state?.checkpoints ?? []} />
      );
    case "agent":
      return (
        <AgentMessageRow
          threadId={threadId}
          row={row}
          prompt={userPromptText(entries, row.index)}
          config={state?.config ?? []}
        />
      );
    case "notice":
      return <NoticeRow row={row} />;
    case "boundary":
      return <BoundaryRow row={row} />;
    case "checkpoint":
      return <CheckpointRow threadId={threadId} row={row} />;
    case "work": {
      const open = expanded[row.key] ?? row.key === liveKey;
      return <WorkGroupRow row={row} expanded={open} onToggle={() => onToggle(row.key, !open)} />;
    }
  }
}

export function ChatTimeline({ threadId }: { threadId: string }) {
  const entries = useAppStore((state) => state.details[threadId]?.entries) ?? EMPTY_ENTRIES;
  const state = useAppStore((state) => state.details[threadId]?.state) ?? null;
  const status = useAppStore((state) => state.threads[threadId]?.status) ?? "idle";
  const busy = statusIsBusy(status);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [atEnd, setAtEnd] = useState(true);

  const items = itemsFor(entries, state, busy);
  const liveKey = busy ? lastWorkKey(items) : null;

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 88,
    // Sizes belong to rows, not positions: a streamed reply replaces the "working" row at the same index, and a
    // height measured for one must not place the other.
    getItemKey: (index) => items[index]?.key ?? index,
    overscan: 6,
  });

  // Follow the end after every commit while the reader is at the end, so streamed text and measured rows stay in view.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller && stickRef.current) scroller.scrollTop = scroller.scrollHeight;
  });

  if (items.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6">
        <div className="flex max-w-xs flex-col items-center gap-2 text-center text-sm text-muted-foreground">
          <MessagesSquare className="size-5 text-subtle-foreground" aria-hidden />
          <p>Nothing here yet. Send a message to start the session.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const scroller = event.currentTarget;
          const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 24;
          stickRef.current = atBottom;
          setAtEnd(atBottom);
        }}
        aria-label="Conversation"
        className="h-full overflow-y-auto px-4 py-4"
      >
        <div
          className="relative mx-auto w-full max-w-3xl"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map((virtual) => {
            const item = items[virtual.index];
            return (
              <div
                key={item.key}
                data-index={virtual.index}
                ref={virtualizer.measureElement}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${virtual.start}px)`,
                }}
                className="py-1"
              >
                <RowView
                  threadId={threadId}
                  item={item}
                  entries={entries}
                  state={state}
                  liveKey={liveKey}
                  expanded={expanded}
                  onToggle={(key, open) =>
                    setExpanded((current) => ({ ...current, [key]: open }))
                  }
                />
              </div>
            );
          })}
        </div>
      </div>
      {atEnd ? null : (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          aria-label="Jump to the latest message"
          onClick={() => {
            stickRef.current = true;
            setAtEnd(true);
            virtualizer.scrollToIndex(items.length - 1, { align: "end" });
          }}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-md"
        >
          <ArrowDown aria-hidden />
          Latest
        </Button>
      )}
    </div>
  );
}
