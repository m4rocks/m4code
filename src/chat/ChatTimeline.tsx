import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownToLine } from "lucide-react";
import { useEffect, useReducer, useRef, useState } from "react";

import type { Entry } from "@/protocol/Entry";
import type { ThreadState } from "@/protocol/ThreadState";
import { useAppStore } from "@/runtime/store";

import { focusComposer, interruptThread } from "./actions";
import { ChatStatusBanner } from "./ChatStatusBanner";
import { matchesFor } from "./find.logic";
import { useFind } from "./find";
import { useChatJump } from "./jump";
import { FindBar } from "./FindBar";
import {
  INITIAL_EXPAND,
  expandReducer,
  isExpanded,
  reportKey,
  runKey,
  thoughtKey,
  toolKey,
  type ExpandAction,
  type ExpandState,
} from "./expand.logic";
import { RunRow } from "./RunRow";
import { noticeOwnsStatus } from "./status.logic";
import {
  AgentMessageRow,
  BoundaryRow,
  NoticeRow,
  SubagentReportRow,
  UserMessageRow,
} from "./TimelineRows";
import { buildTimeline, userPromptText, type TimelineRow, type WorkItem } from "./timeline.logic";
import { TurnStatusRow, turnLineFor, useTurnClock } from "./TurnStatus";
import { DockChip } from "./Trace";

/**
 * The conversation, virtualized so a long session stays smooth.
 *
 * The shape is the old app's `ThreadView`: a 14px-topped list in an 840px column with 22px gutters, each row 10px
 * from the next (18 for the last), an 18px fade at the bottom and a "Jump to latest" pill in the corner once the
 * reader leaves the end. A turn reads as its bubble, its steps folded into runs, the answer, and either
 * "Working… 42s Esc to stop" or "Worked for 42s" — never a rule between turns.
 */

const COLUMN = "mx-auto w-full max-w-[840px]";

const EMPTY_ENTRIES: Entry[] = [];

type TimelineItem =
  | { kind: "row"; key: string; row: TimelineRow }
  | { kind: "banner"; key: string }
  | { kind: "status"; key: string };

function itemsFor(rows: TimelineRow[], notice: boolean): TimelineItem[] {
  const items: TimelineItem[] = rows.map((row) => ({ kind: "row", key: row.key, row }));
  if (notice) items.push({ kind: "banner", key: "session-status" });
  // The old app appended one row past the entries: the turn status. It draws nothing when idle, so it is always there.
  items.push({ kind: "status", key: "turn-status" });
  return items;
}

/** A notice that is still running owns the status line: "Compacting…" already says what is happening. */
function noticeIsActive(entries: Entry[]): boolean {
  return noticeOwnsStatus(
    entries.flatMap((entry) =>
      "Notice" in entry && entry.Notice.event ? [{ active: entry.Notice.event.active }] : [],
    ),
  );
}

function StepRow({
  threadId,
  row,
  entries,
  state,
  full,
  expand,
  dispatch,
  cwd,
  streaming,
}: {
  threadId: string;
  row: TimelineRow;
  entries: Entry[];
  state: ThreadState | null;
  full: boolean;
  expand: ExpandState;
  dispatch: (action: ExpandAction) => void;
  cwd: string | null;
  streaming: boolean;
}) {
  switch (row.kind) {
    case "user":
      return (
        <UserMessageRow
          threadId={threadId}
          row={row}
          checkpoints={state?.checkpoints ?? []}
          config={state?.config ?? []}
        />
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
    case "report":
      return (
        <SubagentReportRow
          row={row}
          open={isExpanded(expand, reportKey(row.index))}
          onToggle={() => dispatch({ type: "toggle", key: reportKey(row.index) })}
        />
      );
    case "work": {
      const key = runKey(row.index);
      const only = row.items.length === 1 ? row.items[0] : null;
      // A run of one step *is* that step, so it is keyed — and opens — as the step rather than as the run.
      const keyOf = (item: WorkItem) =>
        item.kind === "tool" ? toolKey(item.call.id) : thoughtKey(item.index);
      const stepOpen = (item: WorkItem) => isExpanded(expand, keyOf(item));
      return (
        <RunRow
          row={row}
          open={only === null ? isExpanded(expand, key) : stepOpen(only)}
          full={full}
          cwd={cwd}
          streaming={streaming && (only === null || only.kind === "thought")}
          stepOpen={stepOpen}
          onToggle={() => dispatch({ type: "toggle", key: only === null ? key : keyOf(only) })}
          onToggleStep={(item) => dispatch({ type: "toggle", key: keyOf(item) })}
        />
      );
    }
  }
}

export function ChatTimeline({ threadId }: { threadId: string }) {
  const entries = useAppStore((state) => state.details[threadId]?.entries) ?? EMPTY_ENTRIES;
  const state = useAppStore((state) => state.details[threadId]?.state) ?? null;
  const thread = useAppStore((store) => store.threads[threadId]);
  const busy = thread?.status === "working" || thread?.status === "starting";
  const cwd = thread?.cwd ?? null;
  const sessionNotice =
    thread !== undefined &&
    (thread.status === "failed" || thread.status === "limited" || thread.status === "closed");

  const [expand, dispatch] = useReducer(expandReducer, INITIAL_EXPAND);
  const clock = useTurnClock(busy, state?.turnStartedAt ?? null);
  const statusLine = turnLineFor(
    busy,
    state?.turnStartedAt ?? null,
    clock,
    noticeIsActive(entries),
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [atEnd, setAtEnd] = useState(true);

  const rows = buildTimeline(entries);
  const items = itemsFor(rows, sessionNotice);

  // Find in session: the bar's own store holds the query; the timeline counts what matches and brings the cursor's
  // row into view. Matching rows get the old app's card highlight.
  const findOpen = useFind((state) => state.open);
  const findQuery = useFind((state) => state.query);
  const findCursor = useFind((state) => state.cursor);
  const matchedRows = findOpen ? matchesFor(rows, findQuery) : [];
  const matchKey = matchedRows.join(",");
  const matchCount = matchedRows.length;
  useEffect(() => {
    useFind.getState().setCount(matchCount);
  }, [matchCount]);
  // The last *entry* is the one that gets the wider bottom gap, whatever the status row under it draws.
  let lastRowIndex = -1;
  for (let at = items.length - 1; at >= 0; at -= 1) {
    if (items[at].kind === "row") {
      lastRowIndex = at;
      break;
    }
  }
  const lastRow = lastRowIndex === -1 ? undefined : items[lastRowIndex];

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 64,
    // Sizes belong to rows, not positions: a streamed reply replaces the "working" row at the same index, and a
    // height measured for one must not place the other.
    getItemKey: (index) => items[index]?.key ?? index,
    overscan: 6,
  });

  // The cursor's match scrolls into view; the query or the match set changing is what moves it, not every render.
  useEffect(() => {
    if (!findOpen || matchKey === "") return;
    const found = matchKey.split(",");
    const at = Number(found[Math.min(findCursor, found.length - 1)]);
    virtualizer.scrollToIndex(at, { align: "center" });
  }, [findOpen, findCursor, matchKey, virtualizer]);

  // The inspector's outline scrolls the chat to the prompt it names; the request is a store, so one is taken once.
  const jumpEntry = useChatJump((state) => state.entry);
  useEffect(() => {
    if (jumpEntry === null) return;
    const asked = useChatJump.getState().take();
    if (asked === null) return;
    const at = items.findIndex((item) => item.kind === "row" && item.row.index === asked);
    if (at === -1) return;
    stickRef.current = false;
    setAtEnd(false);
    virtualizer.scrollToIndex(at, { align: "start" });
  }, [jumpEntry, items, virtualizer]);

  // Follow the end after every commit while the reader is at the end, so streamed text and measured rows stay in view.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller && stickRef.current) scroller.scrollTop = scroller.scrollHeight;
  });

  // Ctrl+O opens every step (and every folded output); Esc stops the turn, as the old app's chat scope did.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target !== null &&
        (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable);
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "o") {
        event.preventDefault();
        dispatch({ type: "detail", value: !expand.detail });
        return;
      }
      if (event.key === "Escape" && !event.defaultPrevented && useFind.getState().open) {
        event.preventDefault();
        useFind.getState().close();
        return;
      }
      if (event.key === "Escape" && !typing && busy && !event.defaultPrevented) {
        event.preventDefault();
        void interruptThread(threadId);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, expand.detail, threadId]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <FindBar />
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={(event) => {
            const scroller = event.currentTarget;
            const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
            const nextAtEnd = distance <= 1;
            stickRef.current = nextAtEnd;
            setAtEnd(nextAtEnd);
          }}
          aria-label="Conversation"
          // A click anywhere in the conversation puts the caret back in the message box, unless it was a click on a
          // control or the end of a text selection — the old app did the same before a typed word.
          onClick={(event) => {
            const target = event.target as HTMLElement | null;
            if (target?.closest("button, a, input, textarea, select, [role=menu]") !== null) return;
            if ((window.getSelection()?.toString() ?? "").length > 0) return;
            focusComposer();
          }}
          className="scroll-thin h-full overflow-y-auto pt-[14px]"
        >
          <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((virtual) => {
              const item = items[virtual.index];
              const lastEntry = item.kind === "row" && virtual.index === lastRowIndex;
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
                  className={
                    item.kind === "status"
                      ? `px-[22px] pt-[2px] pb-[18px]`
                      : `px-[22px] ${lastEntry ? "pb-[18px]" : "pb-[10px]"}`
                  }
                >
                  <div
                    className={
                      item.kind === "row" && matchedRows.includes(virtual.index)
                        ? `${COLUMN} rounded-[5px] bg-card`
                        : COLUMN
                    }
                  >
                    {item.kind === "status" ? (
                      <TurnStatusRow
                        line={statusLine}
                        onStop={() => void interruptThread(threadId)}
                      />
                    ) : item.kind === "banner" ? (
                      thread ? (
                        <ChatStatusBanner thread={thread} />
                      ) : null
                    ) : (
                      <StepRow
                        threadId={threadId}
                        row={item.row}
                        entries={entries}
                        state={state}
                        full={expand.detail}
                        expand={expand}
                        dispatch={dispatch}
                        cwd={cwd}
                        streaming={
                          busy &&
                          lastRow?.kind === "row" &&
                          lastRow.row.kind === "work" &&
                          lastRow.row.key === item.row.key
                        }
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* The old app's 18px fade: content dissolves into the strip above the message box. */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[18px]"
          style={{ backgroundImage: "linear-gradient(to bottom, transparent, var(--background))" }}
        />

        {atEnd ? null : (
          <div className="absolute right-[24px] bottom-[22px]">
            <DockChip
              lead={<ArrowDownToLine className="size-3" aria-hidden />}
              onClick={() => {
                stickRef.current = true;
                setAtEnd(true);
                virtualizer.scrollToIndex(items.length - 1, { align: "end" });
              }}
            >
              Jump to latest
            </DockChip>
          </div>
        )}
      </div>
    </div>
  );
}
