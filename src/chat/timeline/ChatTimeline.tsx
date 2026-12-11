import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownToLine } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";

import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import type { Entry } from "@/protocol/Entry";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { TurnSpan } from "@/protocol/TurnSpan";
import { pendingFor, settledSends, usePendingSends } from "@/runtime/pendingSends";
import { useAppStore } from "@/runtime/store";

import { focusComposer, interruptThread } from "../actions";
import { ChatStatusBanner } from "../ChatStatusBanner";
import { matchesFor } from "../find/find.logic";
import { useFind } from "../find/useFind";
import { FindBar } from "../find/FindBar";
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
import { SelectionQuote } from "../message/SelectionQuote";
import { turnIsRunning } from "./status.logic";
import {
  AgentMessageRow,
  BoundaryRow,
  NoticeRow,
  SubagentReportRow,
  UserMessageRow,
} from "./TimelineRows";
import { effortLabel } from "@/composer/controls.logic";

import { withHarnessOptions } from "../message/retry.logic";
import { buildTimeline, type TimelineRow, type WorkItem } from "./timeline.logic";
import { foldTurns, type TurnHeader } from "./fold.logic";
import { StartingRow, TurnHeaderRow } from "./TurnHeader";
import { DockChip } from "../parts";

/**
 * The conversation, virtualized so a long session stays smooth.
 *
 * The shape: a list in a 768px column (t3code's, a comfortable line at 15px) with roomy gutters, rows a step apart on
 * the spacing scale (more under the last), an 18px fade at the bottom and a "Jump to latest" pill at the end of the
 * composer's column once the reader leaves the end. A turn reads as its bubble, a header under it ("Working for 42s" while the agent works,
 * then "Worked for 42s"), and the agent's last words, with everything before them folded under the header once the
 * turn is over (`fold.logic.ts`).
 */

const COLUMN = "mx-auto w-full max-w-3xl";

const EMPTY_ENTRIES: Entry[] = [];
const EMPTY_CHECKPOINTS: Checkpoint[] = [];
const EMPTY_CONFIG: ConfigOption[] = [];
const EMPTY_SPANS: TurnSpan[] = [];
const EMPTY_QUEUED: QueuedMessage[] = [];

type TimelineItem =
  | { kind: "row"; key: string; row: TimelineRow }
  | { kind: "turn"; key: string; header: TurnHeader }
  | { kind: "banner"; key: string }
  | { kind: "starting"; key: string };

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
        a.origin === b.origin &&
        a.pending === b.pending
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
  const spans = state?.turns ?? EMPTY_SPANS;
  const turnStartedAt = state?.turnStartedAt ?? null;
  const checkpoints = state?.checkpoints ?? EMPTY_CHECKPOINTS;
  const liveConfig = state?.config ?? EMPTY_CONFIG;
  const harness = useAppStore((store) => store.harnesses.find((info) => info.harness === thread?.harness));
  const threadEffort = thread?.effort ?? null;
  const threadModel = thread?.model ?? null;
  // A session whose agent is not running has no live config; the retry buttons fall back to the harness's own.
  const config = useMemo(
    () => withHarnessOptions(liveConfig, harness, { effort: threadEffort, model: threadModel }, effortLabel),
    [liveConfig, harness, threadEffort, threadModel],
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [atEnd, setAtEnd] = useState(true);

  // What the user sent that the host has not shown yet goes at the end, as their own messages.
  const pending = usePendingSends(pendingFor(threadId));
  const queued = state?.queued ?? EMPTY_QUEUED;
  const settled = useMemo(() => settledSends(pending, entries, queued), [pending, entries, queued]);
  const settledKey = [...settled].join(",");
  useEffect(() => {
    if (settledKey !== "") usePendingSends.getState().remove(threadId, settledKey.split(","));
  }, [settledKey, threadId]);

  const rows = useMemo(
    () => buildTimeline(entries, entryTimestamps, entryOrigins),
    [entries, entryTimestamps, entryOrigins],
  );
  // Drawn after the fold, not folded with the turns: a message sent while a turn runs waits for the host, and must not
  // become the last turn and take the running one's header.
  const pendingRows = useMemo<TimelineRow[]>(
    () =>
      pending
        .filter((send) => !settled.has(send.id))
        .map((send, at) => ({
          kind: "user",
          // Keyed as the host's own row for it will be (`timeline.logic`), so the virtualizer keeps the height it
          // measured when that row takes this one's place.
          key: `user-${entries.length + at}`,
          index: entries.length + at,
          text: send.text,
          ordinal: -1,
          timestamp: send.at,
          origin: null,
          pending: true,
        })),
    [pending, settled, entries.length],
  );
  // Find in session: the bar's own store holds the query; the timeline counts what matches and brings the cursor's
  // row into view. Matching rows get the old app's card highlight, and every turn is shown whole while find looks.
  const findOpen = useFind((state) => state.open);
  const findQuery = useFind((state) => state.query);
  const findCursor = useFind((state) => state.cursor);
  const finding = findOpen && findQuery.trim().length > 0;

  const items = useMemo(() => {
    const folded: TimelineItem[] = foldTurns(rows, {
      spans,
      timestamps: entryTimestamps,
      running: busy,
      turnStartedAt,
      isOpen: (key) => isExpanded(expand, key),
      unfoldAll: finding,
    });
    for (const row of pendingRows) folded.push({ kind: "row", key: row.key, row });
    // Until the host starts the turn (which can take seconds while the agent's CLI loads), say that something is
    // happening; the turn's own "Working for" header takes over once it starts.
    // Keyed as the turn header that replaces it (`fold.logic`), for the same reason as the pending rows.
    const lastPending = pendingRows[pendingRows.length - 1];
    if (lastPending !== undefined && turnStartedAt === null) folded.push({ kind: "starting", key: `turn-${lastPending.index}` });
    if (sessionNotice) folded.push({ kind: "banner", key: "session-status" });
    return folded;
  }, [rows, pendingRows, spans, entryTimestamps, busy, turnStartedAt, expand, finding, sessionNotice]);

  // Matches are counted over the conversation's rows and placed by where those rows sit among the items.
  const matchedRows = useMemo(() => {
    if (!findOpen) return [];
    const shown: TimelineRow[] = [];
    const at: number[] = [];
    items.forEach((item, index) => {
      if (item.kind !== "row") return;
      shown.push(item.row);
      at.push(index);
    });
    return matchesFor(shown, findQuery).map((found) => at[found]!);
  }, [findOpen, items, findQuery]);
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

  // Follow the end while the reader is there. A new step is drawn at the estimated height and measured a frame later,
  // and a running step grows as it streams, so this answers the content's own height changing, not the render that
  // added it: following on the render alone left the view behind until the next item and then jumped.
  const contentRef = useRef<HTMLDivElement>(null);
  /** When the reader last did something that scrolls: a wheel, a touch, a key, or a drag on the scrollbar. */
  const readerScrolledAt = useRef(Number.NEGATIVE_INFINITY);
  const markReaderScroll = useCallback(() => {
    readerScrolledAt.current = performance.now();
  }, []);
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (scroller === null || content === null) return;
    const follow = () => {
      if (stickRef.current) scroller.scrollTop = scroller.scrollHeight;
    };
    follow();
    const sizes = new ResizeObserver(follow);
    sizes.observe(content);
    return () => sizes.disconnect();
  }, []);
  // And before the browser paints a render that added or grew a row, so the estimate is never drawn off the end.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (scroller !== null && stickRef.current) scroller.scrollTop = scroller.scrollHeight;
  });

  const onToggleFold = useCallback((key: string) => dispatch({ type: "toggle", key }), []);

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
            // Only the reader leaves the end. The virtualizer moves the view itself as it measures a row it had only
            // estimated, which reads as a scroll away from the end for a frame; taken as the reader's, it stopped the
            // view following the work and left it to jump later. A scroll the app made puts the view back instead.
            const byReader = performance.now() - readerScrolledAt.current < 300;
            if (distance <= 1) stickRef.current = true;
            else if (byReader) stickRef.current = false;
            else if (stickRef.current) scroller.scrollTop = scroller.scrollHeight;
            setAtEnd(stickRef.current);
          }}
          onWheel={markReaderScroll}
          onTouchMove={markReaderScroll}
          onPointerDown={markReaderScroll}
          onKeyDown={markReaderScroll}
          aria-label="Conversation"
          // A click anywhere in the conversation puts the caret back in the message box, unless it was a click on a
          // control or the end of a text selection — the old app did the same before a typed word.
          onClick={(event) => {
            const target = event.target as HTMLElement | null;
            if (target?.closest("button, a, input, textarea, select, [role=menu]") !== null) return;
            if ((window.getSelection()?.toString() ?? "").length > 0) return;
            focusComposer();
          }}
          // The virtualizer places the rows and keeps the view still when one above it changes size; the browser's own
          // scroll anchoring would correct the same change a second time.
          className="scroll-thin h-full overflow-y-auto pt-6 [overflow-anchor:none]"
        >
          <div ref={contentRef} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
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
                    left: 0,
                    width: "100%",
                    // Placed with `top`, not a transform: WebKitGTK gives every transformed row a layer of its own,
                    // and redrawing those as a footer fades in under a quick pointer could leave a row blank.
                    top: virtual.start,
                  }}
                  className={`px-6 ${lastEntryRow ? "pb-8" : "pb-4"}`}
                >
                  <div
                    className={
                      item.kind === "row" && matchedSet !== null && matchedSet.has(virtual.index)
                        ? `${COLUMN} rounded-[5px] bg-card`
                        : COLUMN
                    }
                  >
                    {item.kind === "turn" ? (
                      <TurnHeaderRow header={item.header} onToggle={onToggleFold} />
                    ) : item.kind === "starting" ? (
                      thread ? (
                        <StartingRow
                          harness={thread.harness}
                          name={harness?.name ?? thread.harness}
                          starting={thread.status === "closed" || thread.status === "starting"}
                        />
                      ) : null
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
            <div className="mx-auto flex w-full max-w-3xl justify-end [&>*]:pointer-events-auto">
              <DockChip
                lead={<ArrowDownToLine className="size-[13px]" aria-hidden />}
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
