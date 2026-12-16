import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownToLine } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";

import { effortLabel } from "@/composer/controls.logic";
import { useNarrow } from "@/hooks/useMediaQuery";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import type { Entry } from "@/protocol/Entry";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { TurnSpan } from "@/protocol/TurnSpan";
import { pendingFor, settledSends, usePendingSends } from "@/runtime/pendingSends";
import { useAppStore } from "@/runtime/store";
import { registerCommands } from "@/shell/commands/registry";

import { focusComposer, interruptThread } from "../actions";
import { matchesForFolded } from "../find/find.logic";
import { useFind } from "../find/useFind";
import { FindBar } from "../find/FindBar";
import { withHarnessOptions } from "../message/retry.logic";
import { SelectionQuote } from "../message/SelectionQuote";
import { DockChip } from "../parts";
import { ActivityBlock } from "./ActivityBlock";
import {
  INITIAL_EXPAND,
  expandReducer,
  isExpanded,
} from "./expand.logic";
import { foldTurns, type FoldedItem } from "./fold.logic";
import { turnIsRunning } from "./status.logic";
import { SubagentNoticeGroup } from "./SubagentNoticeGroup";
import {
  AgentMessageRow,
  NoticeRow,
  UserMessageRow,
} from "./TimelineRows";
import { buildTimeline, type TimelineRow } from "./timeline.logic";
import { StartingRow } from "./TurnHeader";

/**
 * The conversation, virtualized so a long session stays smooth.
 *
 * The shape: a list in a 768px column (t3code's, a comfortable line at 15px) with roomy gutters, rows a step apart on
 * the spacing scale (more under the last), an 18px fade at the bottom and a "Jump to latest" pill at the end of the
 * composer's column once the reader leaves the end. A turn reads as its bubble, a header under it ("Working for 42s" while the agent works,
 * then "Worked for 42s"), and the agent's last words, with everything before them folded under the header once the
 * turn is over (`fold.logic.ts`).
 */

const TOP_INSET = 24;
const COLUMN = "mx-auto w-full max-w-3xl";

const EMPTY_ENTRIES: Entry[] = [];
const EMPTY_CHECKPOINTS: Checkpoint[] = [];
const EMPTY_CONFIG: ConfigOption[] = [];
const EMPTY_SPANS: TurnSpan[] = [];
const EMPTY_QUEUED: QueuedMessage[] = [];

type TimelineItem = FoldedItem | { kind: "starting"; key: string };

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
      return (
        b.kind === "notice" &&
        a.text === b.text &&
        a.error === b.error &&
        a.event === b.event &&
        a.threadId === b.threadId &&
        a.timestamp === b.timestamp
      );
    case "boundary":
      return b.kind === "boundary" && a.text === b.text;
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
  readOnly: boolean;
  streaming: boolean;
}

function areStepRowPropsEqual(prev: StepRowProps, next: StepRowProps): boolean {
  return (
    prev.threadId === next.threadId &&
    prev.streaming === next.streaming &&
    prev.readOnly === next.readOnly &&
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
  readOnly,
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
          readOnly={readOnly}
        />
      );
    case "agent":
      return <AgentMessageRow streaming={streaming} threadId={threadId} row={row} readOnly={readOnly} />;
    case "notice":
      return <NoticeRow row={row} />;
    case "boundary":
      return null;
    case "work":
      // `foldTurns` converts every work row into an `ActivityBlockData`.
      return null;
  }
}, areStepRowPropsEqual);

export function ChatTimeline({ threadId, readOnly = false }: { threadId: string; readOnly?: boolean }) {
  const narrow = useNarrow();
  const entries = useAppStore((state) => state.details[threadId]?.entries) ?? EMPTY_ENTRIES;
  const entryTimestamps = useAppStore((state) => state.details[threadId]?.entryTimestamps);
  const entryOrigins = useAppStore((state) => state.details[threadId]?.entryOrigins);
  const state = useAppStore((state) => state.details[threadId]?.state) ?? null;
  const thread = useAppStore((store) => store.threads[threadId]);
  // A turn waiting on the user is still running: only the host clearing its start says it is over.
  const busy = turnIsRunning(thread?.status, state?.turnStartedAt);
  const cwd = thread?.cwd ?? null;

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
          origin: send.origin ?? null,
          pending: true,
        })),
    [pending, settled, entries.length],
  );
  // Find in session: only active on the main interactive conversation, never hijacked by read-only subagent panes.
  const findOpen = useFind((state) => !readOnly && state.open);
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
    // happening; the turn's live Activity Block takes over at the exact same key once it starts.
    const lastPending = pendingRows[pendingRows.length - 1];
    if (lastPending !== undefined && turnStartedAt === null) folded.push({ kind: "starting", key: `turn-${lastPending.index}` });
    return folded;
  }, [rows, pendingRows, spans, entryTimestamps, busy, turnStartedAt, expand, finding]);

  // Matches are counted across both rows and activity blocks so Find in Session highlights and scrolls to either.
  const matchedRows = useMemo(
    () => (findOpen ? matchesForFolded(items, findQuery) : []),
    [findOpen, items, findQuery],
  );
  const matchedSet = useMemo(() => (matchedRows.length === 0 ? null : new Set(matchedRows)), [matchedRows]);
  const matchKey = matchedRows.join(",");
  const matchCount = matchedRows.length;
  useEffect(() => {
    if (readOnly) return;
    useFind.getState().setCount(matchCount);
  }, [matchCount, readOnly]);
  // The last content item gets the wider bottom gap.
  const lastRowIndex = useMemo(() => {
    for (let at = items.length - 1; at >= 0; at -= 1) {
      if (items[at]!.kind !== "starting") return at;
    }
    return -1;
  }, [items]);

  // A queued send only becomes a turn when it leaves the dock. Count visible openers so a
  // notice inserted before a pending steer can't start a second scroll on acknowledgement.
  let count = 0;
  let latest: number | undefined;
  for (const [index, item] of items.entries()) {
    if (item.kind !== "row" || item.row.kind !== "user") continue;
    count += 1;
    latest = index;
  }
  const loaded = entries !== EMPTY_ENTRIES;
  const [turn, setTurn] = useState({ loaded, count, anchored: pendingRows.length > 0 });
  if (turn.count !== count || turn.loaded !== loaded) {
    setTurn({
      loaded,
      count,
      anchored: !readOnly && count > turn.count && (turn.loaded || pendingRows.length > 0),
    });
  }
  const anchor = turn.anchored ? latest : undefined;
  const followingTurn = useRef(false);
  const [animated, setAnimated] = useState<number | null>(null);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 64,
    // Keep top breathing room inside the virtualized content instead of padding the scrollport, so sticky headers
    // inside expanded activity blocks stay flush against the top bar.
    paddingStart: TOP_INSET,
    // Sizes belong to rows, not positions: a streamed reply replaces the "working" row at the same index, and a
    // height measured for one must not place the other.
    getItemKey: (index) => items[index]?.key ?? index,
    overscan: 6,
  });

  const height = virtualizer.getTotalSize();
  const top = anchor === undefined ? undefined : virtualizer.measurementsCache[anchor]?.start;
  const target = top === undefined ? undefined : Math.max(0, top - TOP_INSET);
  // Measurements can change during the slide (for instance when Working folds on a
  // steer). Keep the original clock and update the destination without restarting it.
  const slide = useRef<{ count: number; from: number; started: number } | null>(null);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || target === undefined) {
      followingTurn.current = false;
      slide.current = null;
      return;
    }
    if (slide.current?.count !== turn.count) {
      followingTurn.current = true;
      stickRef.current = false;
      slide.current = { count: turn.count, from: scroller.scrollTop, started: performance.now() };
    }
    const { from, started } = slide.current;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0;
    const move = () => {
      if (!followingTurn.current) return;
      const progress = reduced ? 1 : Math.min(1, (performance.now() - started) / 320);
      scroller.scrollTop = target + (from - target) * (1 - progress) ** 3;
      if (progress < 1) frame = requestAnimationFrame(move);
    };
    move();
    return () => cancelAnimationFrame(frame);
  }, [target, turn.count]);

  // The cursor's match scrolls into view; the query or the match set changing is what moves it, not every render.
  useEffect(() => {
    if (!findOpen || matchKey === "") return;
    const found = matchKey.split(",");
    const at = Number(found[Math.min(findCursor, found.length - 1)]);
    followingTurn.current = false;
    stickRef.current = false;
    virtualizer.scrollToIndex(at, { align: "center" });
  }, [findOpen, findCursor, matchKey, virtualizer]);

  // Follow the end while the reader is there. A new step is drawn at the estimated height and measured a frame later,
  // and a running step grows as it streams, so this answers the content's own height changing, not the render that
  // added it: following on the render alone left the view behind until the next item and then jumped.
  const contentRef = useRef<HTMLDivElement>(null);
  /** When the reader last did something that scrolls: a wheel, a touch, a key, or a drag on the scrollbar. */
  const readerScrolledAt = useRef(Number.NEGATIVE_INFINITY);
  // The way to the top of a long conversation, which a phone reaches by tapping its title. Counted as the reader's own
  // scroll, so the view stops following the work instead of snapping back to the end.
  useEffect(
    () =>
      readOnly
        ? undefined
        : registerCommands([
            {
              id: "conversation.top",
              title: "Go to the top of the conversation",
              group: "View",
              run: () => {
                followingTurn.current = false;
                stickRef.current = false;
                readerScrolledAt.current = performance.now();
                setAtEnd(false);
                scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
              },
            },
          ]),
    [readOnly],
  );
  const markReaderScroll = useCallback(() => {
    followingTurn.current = false;
    readerScrolledAt.current = performance.now();
  }, []);
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (scroller === null || content === null) return;
    const follow = () => {
      if (stickRef.current) scroller.scrollTop = scroller.scrollHeight;
      setAtEnd(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1);
    };
    follow();
    const sizes = new ResizeObserver(follow);
    sizes.observe(content);
    sizes.observe(scroller);
    return () => sizes.disconnect();
  }, []);
  // And before the browser paints a render that added or grew a row, so the estimate is never drawn off the end.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (scroller !== null && stickRef.current) scroller.scrollTop = scroller.scrollHeight;
  });

  const onToggleFold = useCallback((key: string) => dispatch({ type: "toggle", key }), []);
  const onStopTurn = useCallback(() => {
    void interruptThread(threadId);
  }, [threadId]);
  const isStepOpen = useCallback((key: string) => isExpanded(expand, key), [expand]);

  // Ctrl+O opens every step (and every folded output); Esc stops the turn, as the old app's chat scope did.
  useEffect(() => {
    if (readOnly) return;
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
  }, [busy, expand.detail, readOnly, threadId]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {readOnly ? null : <FindBar />}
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
            if (followingTurn.current) {
              setAtEnd(distance <= 1);
              return;
            }
            if (distance <= 1) stickRef.current = true;
            else if (byReader) stickRef.current = false;
            else if (stickRef.current) scroller.scrollTop = scroller.scrollHeight;
            setAtEnd(stickRef.current);
          }}
          onWheel={markReaderScroll}
          onTouchMove={markReaderScroll}
          onPointerDown={markReaderScroll}
          onKeyDown={markReaderScroll}
          aria-label={readOnly ? "Subagent conversation" : "Conversation"}
          // On desktop, a click anywhere in the conversation puts the caret back in the message box, unless it was a
          // click on a control or the end of a text selection. Disabled on mobile so tapping to read never opens the
          // soft keyboard.
          onClick={
            readOnly || narrow
              ? undefined
              : (event) => {
                  const target = event.target as HTMLElement | null;
                  if (target?.closest("button, a, input, textarea, select, [role=button], [role=menu]") !== null) return;
                  if ((window.getSelection()?.toString() ?? "").length > 0) return;
                  focusComposer();
                }
          }
          // The virtualizer places the rows and keeps the view still when one above it changes size; the browser's own
          // scroll anchoring would correct the same change a second time.
          className="scroll-thin h-full overflow-y-auto [overflow-anchor:none]"
        >
          <div
            ref={contentRef}
            className="relative w-full"
            style={{ height, minHeight: target === undefined ? undefined : `calc(100% + ${target}px)` }}
          >
            {virtualizer.getVirtualItems().map((virtual) => {
              const item = items[virtual.index]!;
              const lastEntryRow = virtual.index === lastRowIndex;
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
                  data-sent={(virtual.index === anchor && animated !== turn.count) || undefined}
                  onAnimationEnd={virtual.index === anchor ? (event) => {
                    if (event.animationName === "sent-message") setAnimated(turn.count);
                  } : undefined}
                  className={`px-6 ${lastEntryRow ? "pb-8" : "pb-4"}`}
                >
                  <div
                    className={
                      matchedSet !== null && matchedSet.has(virtual.index)
                        ? `${COLUMN} rounded-[5px] bg-card`
                        : COLUMN
                    }
                  >
                    {item.kind === "activity" ? (
                      <ActivityBlock
                        block={item.block}
                        cwd={cwd}
                        threadId={readOnly ? undefined : threadId}
                        harness={thread?.harness}
                        full={expand.detail}
                        stepOpen={isStepOpen}
                        onToggleBlock={onToggleFold}
                        onToggleStep={onToggleFold}
                        onStop={readOnly ? undefined : onStopTurn}
                      />
                    ) : item.kind === "subagents" ? (
                      <SubagentNoticeGroup threadId={threadId} group={item.group} forceOpen={finding} />
                    ) : item.kind === "starting" ? (
                      thread ? (
                        <StartingRow
                          harness={thread.harness}
                          name={harness?.name ?? thread.harness}
                          starting={thread.status === "closed" || thread.status === "starting"}
                        />
                      ) : null
                    ) : (
                      <StepRow
                        threadId={threadId}
                        row={item.row}
                        streaming={item.streaming === true}
                        checkpoints={item.row.kind === "user" ? checkpoints : EMPTY_CHECKPOINTS}
                        config={item.row.kind === "user" ? config : EMPTY_CONFIG}
                        readOnly={readOnly}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {readOnly ? null : <SelectionQuote threadId={threadId} container={scrollRef} />}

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
                  followingTurn.current = false;
                  stickRef.current = true;
                  setAtEnd(true);
                  scrollRef.current?.scrollTo({ top: height });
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
