import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownToLine } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";

import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import type { Entry } from "@/protocol/Entry";
import { useAppStore } from "@/runtime/store";

import { focusComposer, interruptThread } from "./actions";
import { ChatStatusBanner } from "./ChatStatusBanner";
import { matchesFor } from "./find.logic";
import { useFind } from "./find";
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
import { SelectionQuote } from "./SelectionQuote";
import { noticeOwnsStatus, turnIsRunning } from "./status.logic";
import {
  AgentMessageRow,
  BoundaryRow,
  NoticeRow,
  SubagentReportRow,
  UserMessageRow,
} from "./TimelineRows";
import { buildTimeline, type TimelineRow, type WorkItem } from "./timeline.logic";
import { LiveTurnStatusRow } from "./TurnStatus";
import { DockChip } from "./Trace";

/**
 * The conversation, virtualized so a long session stays smooth.
 *
 * The shape is the old app's `ThreadView`: a 14px-topped list in an 840px column with 22px gutters, each row 10px
 * from the next (18 for the last), an 18px fade at the bottom and a "Jump to latest" pill at the end of the composer's column once the
 * reader leaves the end. A turn reads as its bubble, its steps folded into runs, the answer, and either
 * "Working… 42s Esc to stop" or "Worked for 42s" — never a rule between turns.
 */

const COLUMN = "mx-auto w-full max-w-[840px]";

const EMPTY_ENTRIES: Entry[] = [];
const EMPTY_CHECKPOINTS: Checkpoint[] = [];
const EMPTY_CONFIG: ConfigOption[] = [];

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
  const notices: { active: boolean }[] = [];
  for (const entry of entries) {
    if ("Notice" in entry && entry.Notice.event) {
      notices.push({ active: entry.Notice.event.active });
    }
  }
  return noticeOwnsStatus(notices);
}

function sameTimelineRow(a: TimelineRow, b: TimelineRow): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.key !== b.key || a.index !== b.index) return false;
  switch (a.kind) {
    case "user":
      return (
        b.kind === "user" &&
        a.text === b.text &&
        a.ordinal === b.ordinal &&
        a.timestamp === b.timestamp &&
        a.origin === b.origin
      );
    case "agent":
      return b.kind === "agent" && a.text === b.text && a.timestamp === b.timestamp;
    case "notice":
      return b.kind === "notice" && a.text === b.text && a.error === b.error && a.event === b.event;
    case "boundary":
      return b.kind === "boundary" && a.text === b.text;
    case "report":
      return (
        b.kind === "report" &&
        a.report.id === b.report.id &&
        a.report.state === b.report.state &&
        a.report.title === b.report.title &&
        a.report.body === b.report.body
      );
    case "work": {
      if (b.kind !== "work" || a.items.length !== b.items.length) return false;
      for (let i = 0; i < a.items.length; i++) {
        const ai = a.items[i]!;
        const bi = b.items[i]!;
        if (ai.kind !== bi.kind || ai.index !== bi.index) return false;
        if (ai.kind === "tool" && bi.kind === "tool" && ai.call !== bi.call) return false;
        if (ai.kind === "thought" && bi.kind === "thought" && ai.text !== bi.text) return false;
      }
      return true;
    }
  }
}

interface StepRowProps {
  threadId: string;
  row: TimelineRow;
  checkpoints: Checkpoint[];
  config: ConfigOption[];
  full: boolean;
  open: boolean;
  expand: ExpandState | null;
  dispatch: (action: ExpandAction) => void;
  cwd: string | null;
  streaming: boolean;
}

function areStepRowPropsEqual(prev: StepRowProps, next: StepRowProps): boolean {
  return (
    prev.threadId === next.threadId &&
    prev.full === next.full &&
    prev.open === next.open &&
    prev.expand === next.expand &&
    prev.cwd === next.cwd &&
    prev.streaming === next.streaming &&
    prev.dispatch === next.dispatch &&
    prev.checkpoints === next.checkpoints &&
    prev.config === next.config &&
    sameTimelineRow(prev.row, next.row)
  );
}

const StepRow = memo(function StepRow({
  threadId,
  row,
  checkpoints,
  config,
  full,
  open,
  expand,
  dispatch,
  cwd,
  streaming,
}: StepRowProps) {
  switch (row.kind) {
    case "user":
      return (
        <UserMessageRow
          threadId={threadId}
          row={row}
          checkpoints={checkpoints}
          config={config}
        />
      );
    case "agent":
      return <AgentMessageRow threadId={threadId} row={row} />;
    case "notice":
      return <NoticeRow row={row} />;
    case "boundary":
      return <BoundaryRow row={row} />;
    case "report":
      return (
        <SubagentReportRow
          row={row}
          open={open}
          onToggle={() => dispatch({ type: "toggle", key: reportKey(row.index) })}
        />
      );
    case "work": {
      const key = runKey(row.index);
      const only = row.items.length === 1 ? row.items[0] : null;
      // A run of one step *is* that step, so it is keyed — and opens — as the step rather than as the run.
      const keyOf = (item: WorkItem) =>
        item.kind === "tool" ? toolKey(item.call.id) : thoughtKey(item.index);
      const stepOpen = (item: WorkItem) => (expand !== null ? isExpanded(expand, keyOf(item)) : false);
      return (
        <RunRow
          row={row}
          open={open}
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
}, areStepRowPropsEqual);

function rowOpen(row: TimelineRow, expand: ExpandState): boolean {
  if (row.kind === "report") return isExpanded(expand, reportKey(row.index));
  if (row.kind === "work") {
    const only = row.items.length === 1 ? row.items[0] : null;
    if (only === null) return isExpanded(expand, runKey(row.index));
    return isExpanded(expand, only.kind === "tool" ? toolKey(only.call.id) : thoughtKey(only.index));
  }
  return false;
}

export function ChatTimeline({ threadId }: { threadId: string }) {
  const entries = useAppStore((state) => state.details[threadId]?.entries) ?? EMPTY_ENTRIES;
  const entryTimestamps = useAppStore((state) => state.details[threadId]?.entryTimestamps);
  const entryOrigins = useAppStore((state) => state.details[threadId]?.entryOrigins);
  const state = useAppStore((state) => state.details[threadId]?.state) ?? null;
  const thread = useAppStore((store) => store.threads[threadId]);
  // A turn waiting on the user is still running: only the host clearing its start says it is over.
  const busy = turnIsRunning(thread?.status, state?.turnStartedAt);
  const cwd = thread?.cwd ?? null;
  const sessionNotice =
    thread !== undefined &&
    (thread.status === "failed" || thread.status === "limited");

  const [expand, dispatch] = useReducer(expandReducer, INITIAL_EXPAND);
  const noticeActive = useMemo(() => noticeIsActive(entries), [entries]);
  const checkpoints = state?.checkpoints ?? EMPTY_CHECKPOINTS;
  const config = state?.config ?? EMPTY_CONFIG;

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [atEnd, setAtEnd] = useState(true);

  const rows = useMemo(
    () => buildTimeline(entries, entryTimestamps, entryOrigins),
    [entries, entryTimestamps, entryOrigins],
  );
  const items = useMemo(() => itemsFor(rows, sessionNotice), [rows, sessionNotice]);

  // Find in session: the bar's own store holds the query; the timeline counts what matches and brings the cursor's
  // row into view. Matching rows get the old app's card highlight.
  const findOpen = useFind((state) => state.open);
  const findQuery = useFind((state) => state.query);
  const findCursor = useFind((state) => state.cursor);
  const matchedRows = useMemo(() => (findOpen ? matchesFor(rows, findQuery) : []), [findOpen, rows, findQuery]);
  const matchedSet = useMemo(() => (matchedRows.length === 0 ? null : new Set(matchedRows)), [matchedRows]);
  const matchKey = matchedRows.join(",");
  const matchCount = matchedRows.length;
  useEffect(() => {
    useFind.getState().setCount(matchCount);
  }, [matchCount]);
  // The last *entry* is the one that gets the wider bottom gap, whatever the status row under it draws.
  const lastRowIndex = useMemo(() => {
    for (let at = items.length - 1; at >= 0; at -= 1) {
      if (items[at]!.kind === "row") return at;
    }
    return -1;
  }, [items]);
  const lastRow = lastRowIndex === -1 ? undefined : items[lastRowIndex];
  const lastEntry = entries.length > 0 ? entries[entries.length - 1] : undefined;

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

  // Follow the end when conversation content grows or streams while the reader is at the end.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller && stickRef.current) scroller.scrollTop = scroller.scrollHeight;
  }, [items.length, lastEntry, busy]);

  const onStop = useCallback(() => {
    void interruptThread(threadId);
  }, [threadId]);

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
              const item = items[virtual.index]!;
              const lastEntryRow = item.kind === "row" && virtual.index === lastRowIndex;
              const open = item.kind === "row" ? rowOpen(item.row, expand) : false;
              const rowExpand =
                item.kind === "row" && item.row.kind === "work" && open && item.row.items.length > 1
                  ? expand
                  : null;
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
                      : `px-[22px] ${lastEntryRow ? "pb-[18px]" : "pb-[10px]"}`
                  }
                >
                  <div
                    className={
                      item.kind === "row" && matchedSet !== null && matchedSet.has(virtual.index)
                        ? `${COLUMN} rounded-[5px] bg-card`
                        : COLUMN
                    }
                  >
                    {item.kind === "status" ? (
                      <LiveTurnStatusRow
                        busy={busy}
                        turnStartedAt={state?.turnStartedAt ?? null}
                        noticeOwnsStatus={noticeActive}
                        onStop={onStop}
                      />
                    ) : item.kind === "banner" ? (
                      thread ? (
                        <ChatStatusBanner thread={thread} />
                      ) : null
                    ) : (
                      <StepRow
                        threadId={threadId}
                        row={item.row}
                        checkpoints={item.row.kind === "user" ? checkpoints : EMPTY_CHECKPOINTS}
                        config={item.row.kind === "user" ? config : EMPTY_CONFIG}
                        full={expand.detail}
                        open={open}
                        expand={rowExpand}
                        dispatch={dispatch}
                        cwd={item.row.kind === "work" ? cwd : null}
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

        <SelectionQuote threadId={threadId} container={scrollRef} />

        {/* The old app's 18px fade: content dissolves into the strip above the message box. */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[18px]"
          style={{ backgroundImage: "linear-gradient(to bottom, transparent, var(--background))" }}
        />

        {atEnd ? null : (
          // The composer's own column and gutter, so the pill lines up with the box's end rather than the pane's.
          <div className="pointer-events-none absolute inset-x-0 bottom-[10px] flex px-4">
            <div className="mx-auto flex w-full max-w-[840px] justify-end [&>*]:pointer-events-auto">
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
          </div>
        )}
      </div>
    </div>
  );
}
