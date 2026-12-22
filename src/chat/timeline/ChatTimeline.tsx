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
import { loadThread, useLoadFailures } from "@/runtime/details";
import { useAppStore } from "@/runtime/store";
import { registerCommands } from "@/shell/commands/registry";
import { Button } from "@/ui/button";
import { LoadingRows } from "@/ui/loading-rows";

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
import { foldTurns, type ActivityBlockData, type SubagentGroupData } from "./fold.logic";
import { isHiddenPrompt } from "./report.logic";
import { turnIsRunning } from "./status.logic";
import { SubagentNoticeGroup } from "./SubagentNoticeGroup";
import {
  AgentMessageRow,
  NoticeRow,
  UserMessageRow,
} from "./TimelineRows";
import { buildTimeline, type TimelineRow } from "./timeline.logic";
import { TurnChanges } from "./TurnChanges";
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

// Keep the previous row outside the viewport when a user bubble is anchored (pb-4 below).
const TOP_INSET = 16;
const COLUMN = "mx-auto w-full max-w-3xl";

const EMPTY_ENTRIES: Entry[] = [];
const EMPTY_CHECKPOINTS: Checkpoint[] = [];
const EMPTY_CONFIG: ConfigOption[] = [];
const EMPTY_SPANS: TurnSpan[] = [];
const EMPTY_QUEUED: QueuedMessage[] = [];

type TimelineItem =
  | { kind: "row"; key: string; row: TimelineRow; streaming?: boolean }
  | { kind: "activity"; key: string; block: ActivityBlockData }
  | { kind: "subagents"; key: string; group: SubagentGroupData }
  | { kind: "starting"; key: string }
  | { kind: "changes"; key: string; ordinal: number };

/**
 * How tall a row is likely to be before it is drawn. Close enough that opening a conversation draws a screenful of long
 * replies, not the twenty of them that would fit if each were one line.
 */
function estimatedHeight(item: TimelineItem, narrow: boolean): number {
  if (item.kind !== "row" || !("text" in item.row)) return 64;
  return 64 + Math.floor(item.row.text.length / (narrow ? 40 : 90)) * 24;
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
  const waiting = state?.pending[0]?.kind ?? null;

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
  const [atEnd, setAtEnd] = useState(true);
  const [atStart, setAtStart] = useState(true);

  // What the user sent that the host has not shown yet goes at the end, as their own messages.
  const pending = usePendingSends(pendingFor(threadId));
  const queued = state?.queued ?? EMPTY_QUEUED;
  // A steer the host holds until the agent reads it shows here rather than in the queue dock. A notice m4code steers in
  // for the model (a usage warning) shows as its compact notice row, not as the user's words.
  const { settled, waiting: held, inline, arrived } = useMemo(() => {
    const isInline = (message: QueuedMessage) => busy && message.origin?.kind === "steer" && !isHiddenPrompt(message.text);
    const sends = settledSends(pending, entries, queued, isInline);
    const drawn = new Set(sends.waiting.values());
    const inline: QueuedMessage[] = [];
    // A message joins the conversation a moment before it leaves the queue, and must not show twice meanwhile.
    const arrived: [string, number][] = [];
    for (const message of queued) {
      if (!isInline(message) || drawn.has(message.id)) continue;
      const at = entries
        .map((entry, index) => "User" in entry && entry.User.trim() === message.text.trim() && (entryTimestamps?.[index] ?? 0) >= message.createdAt)
        .lastIndexOf(true);
      if (at === -1) inline.push(message);
      else arrived.push([message.id, at]);
    }
    return { ...sends, inline, arrived };
  }, [pending, entries, entryTimestamps, queued, busy]);
  useEffect(() => {
    if (settled.size > 0) usePendingSends.getState().remove(threadId, [...settled.keys()]);
    if (held.size > 0) usePendingSends.getState().wait(threadId, held);
  }, [settled, held, threadId]);
  // The host's row for a message takes the key the pending one had. Under a key of its own the bubble on screen would be
  // thrown away and drawn again, in the middle of rising in.
  const [sentKeys, setSentKeys] = useState<ReadonlyMap<number, string>>(new Map());
  const landed = [
    ...arrived.filter(([, at]) => !sentKeys.has(at)),
    ...[...settled].filter((sent): sent is [string, number] => sent[1] !== "queue" && sentKeys.get(sent[1]) !== `user-${sent[0]}`),
  ];
  if (landed.length > 0) setSentKeys(new Map([...sentKeys, ...landed.map(([id, at]) => [at, `user-${id}`] as const)]));

  const rows = useMemo(
    () =>
      buildTimeline(entries, entryTimestamps, entryOrigins).map((row) => {
        const key = row.kind === "user" ? sentKeys.get(row.index) : undefined;
        return key === undefined ? row : { ...row, key };
      }),
    [entries, entryTimestamps, entryOrigins, sentKeys],
  );
  // Drawn after the fold, not folded with the turns: a message sent while a turn runs waits for the host, and must not
  // become the last turn and take the running one's header.
  const pendingRows = useMemo<Extract<TimelineRow, { kind: "user" }>[]>(
    () =>
      [
        // Sent from another device, or before this conversation was opened here.
        ...inline.map((message) => ({ id: message.id, text: message.text, at: message.createdAt, origin: message.origin })),
        ...pending.filter((send) => !settled.has(send.id)),
      ].map((send, at) => ({
        kind: "user",
        key: `user-${send.id}`,
        index: entries.length + at,
        text: send.text,
        ordinal: -1,
        timestamp: send.at,
        origin: send.origin ?? null,
        pending: true,
      })),
    [pending, settled, inline, entries.length],
  );
  // Find in session: only active on the main interactive conversation, never hijacked by read-only subagent panes.
  const findOpen = useFind((state) => !readOnly && state.open);
  const findQuery = useFind((state) => state.query);
  const findCursor = useFind((state) => state.cursor);
  const finding = findOpen && findQuery.trim().length > 0;

  const ended = thread?.status === "failed" || thread?.status === "limited" ? thread.status : null;
  const items = useMemo(() => {
    const folded: TimelineItem[] = foldTurns(rows, {
      spans,
      timestamps: entryTimestamps,
      running: busy,
      ended,
      turnStartedAt,
      isOpen: (key) => isExpanded(expand, key),
      unfoldAll: finding,
    });
    // Only a turn that used a tool able to write is worth asking the host about.
    const checkpoint = checkpoints[checkpoints.length - 1];
    if (!readOnly && !busy && pendingRows.length === 0 && checkpoint !== undefined && folded.some((item) =>
      item.kind === "activity" && item.block.steps.some((step) =>
        step.kind === "tool" && step.index >= checkpoint.entryIndex && (step.call.kind === "edit" || step.call.kind === "execute")))) {
      folded.push({ kind: "changes", key: `changes-${checkpoint.ordinal}`, ordinal: checkpoint.ordinal });
    }
    for (const row of pendingRows) folded.push({ kind: "row", key: row.key, row });
    // Until the host starts the turn (which can take seconds while the agent's CLI loads), say that something is
    // happening; the turn's live Activity Block takes over at the exact same key once it starts.
    const lastPending = pendingRows[pendingRows.length - 1];
    if (lastPending !== undefined && !lastPending.origin && turnStartedAt === null) folded.push({ kind: "starting", key: `turn-${lastPending.index}` });
    return folded;
  }, [rows, pendingRows, spans, entryTimestamps, busy, ended, turnStartedAt, expand, finding, checkpoints, readOnly]);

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

  // Track visible user openers so sending a message anchors that bubble at the top of the viewport, while
  // acknowledging a pending send (same visible count) does not restart the scroll.
  let userCount = 0;
  let latestUserIndex: number | undefined;
  for (const [index, item] of items.entries()) {
    if (item.kind !== "row" || item.row.kind !== "user") continue;
    userCount += 1;
    latestUserIndex = index;
  }
  const loaded = entries !== EMPTY_ENTRIES;
  const [turn, setTurn] = useState({ loaded, count: userCount, anchored: !readOnly && pendingRows.length > 0 });
  if (turn.count !== userCount || turn.loaded !== loaded) {
    const newTurn = !readOnly && userCount > turn.count && (turn.loaded || pendingRows.length > 0);
    setTurn({
      loaded,
      count: userCount,
      anchored: newTurn || (turn.anchored && userCount === turn.count),
    });
  }
  const anchor = readOnly ? undefined : latestUserIndex;
  // The sent bubble rises in once per turn: a row remounted by the virtualizer must not play it again.
  const [animated, setAnimated] = useState<number | null>(null);

  // A virtualizer correction can reach the end too. Only a user scroll or Jump to latest opts into following.
  const follow = useRef<"opening" | "sending" | "latest" | "idle">("opening");
  const userScrolling = useRef(false);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => estimatedHeight(items[index]!, narrow),
    // It opens at the end: starting there draws the last screenful once, not the first one and then the last.
    initialOffset: () => Number.MAX_SAFE_INTEGER,
    // Keep top breathing room inside the virtualized content instead of padding the scrollport, so sticky headers
    // inside expanded activity blocks stay flush against the top bar.
    paddingStart: TOP_INSET,
    // Sizes belong to rows, not positions: a streamed reply replaces the "working" row at the same index, and a
    // height measured for one must not place the other.
    getItemKey: (index) => items[index]?.key ?? index,
    overscan: 6,
  });

  const height = virtualizer.getTotalSize();
  const anchorTop = anchor === undefined ? undefined : virtualizer.measurementsCache[anchor]?.start;
  const anchorTarget = anchorTop === undefined ? undefined : Math.max(0, anchorTop - TOP_INSET);

  // Slide a newly sent user message bubble to the top of the viewport once, keeping the same clock if row
  // measurements above it shift during the slide, and stopping immediately on completion or user scroll.
  const slide = useRef<{ count: number; from: number; started: number } | null>(null);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !turn.anchored || anchorTarget === undefined) {
      slide.current = null;
      return;
    }
    if (slide.current?.count !== turn.count) {
      userScrolling.current = false;
      follow.current = "sending";
      slide.current = { count: turn.count, from: scroller.scrollTop, started: performance.now() };
    }
    if (follow.current !== "sending") return;
    const { from, started } = slide.current;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0;
    const move = () => {
      if (follow.current !== "sending") return;
      const progress = reduced ? 1 : Math.min(1, (performance.now() - started) / 320);
      scroller.scrollTop = anchorTarget + (from - anchorTarget) * (1 - progress) ** 3;
      if (progress < 1) {
        frame = requestAnimationFrame(move);
      } else {
        follow.current = "latest";
        scroller.scrollTop = scroller.scrollHeight;
      }
    };
    move();
    return () => cancelAnimationFrame(frame);
  }, [anchorTarget, turn.anchored, turn.count]);

  const beginScroll = () => {
    userScrolling.current = true;
    if (follow.current !== "latest") follow.current = "idle";
  };

  // The cursor's match scrolls into view; the query or the match set changing is what moves it, not every render.
  useEffect(() => {
    if (!findOpen || matchKey === "") return;
    const found = matchKey.split(",");
    const at = Number(found[Math.min(findCursor, found.length - 1)]);
    userScrolling.current = false;
    follow.current = "idle";
    virtualizer.scrollToIndex(at, { align: "center" });
  }, [findOpen, findCursor, matchKey, virtualizer]);

  const contentRef = useRef<HTMLDivElement>(null);
  // The way to the top of a long conversation, which a phone reaches by tapping its title.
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
                userScrolling.current = false;
                follow.current = "idle";
                setAtEnd(false);
                scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
              },
            },
          ]),
    [readOnly],
  );

  // Keep the bottom in view as estimates become measurements, even if the mobile pane
  // starts hidden. A keyboard resize or streaming reply should move only a pinned view.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content || !loaded) return;
    const syncEnd = () => {
      if (follow.current === "latest") scroller.scrollTop = scroller.scrollHeight;
      if (follow.current === "opening") scroller.scrollTop = scroller.scrollHeight;
      setAtEnd(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1);
    };
    syncEnd();
    const sizes = new ResizeObserver(syncEnd);
    sizes.observe(content);
    sizes.observe(scroller);
    return () => sizes.disconnect();
  }, [anchorTarget, loaded]);

  // Pin before paint when virtualized rows grow while following the bottom.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !loaded) return;
    if (follow.current === "latest" || follow.current === "opening") {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, [height, loaded]);

  const onToggleFold = useCallback((key: string) => dispatch({ type: "toggle", key }), []);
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
        // An overlay or dialog that is open owns Escape: it closes (or the pane inside it steps back) instead of
        // stopping the turn behind it.
        if (document.querySelector('[role="dialog"], [role="alertdialog"], [data-slot="backdrop"], [data-slot="dialog-overlay"]')) return;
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
            if (userScrolling.current) follow.current = distance <= 1 ? "latest" : "idle";
            setAtEnd(distance <= 1);
            setAtStart(scroller.scrollTop <= 1);
          }}
          onScrollEnd={() => { userScrolling.current = false; }}
          onWheel={(event) => {
            if (event.deltaY > 0 && atEnd) follow.current = "latest";
            else {
              beginScroll();
              if (event.deltaY < 0) follow.current = "idle";
            }
          }}
          onTouchMove={beginScroll}
          onPointerDown={(event) => {
            if (event.pointerType === "mouse" && event.target === event.currentTarget) beginScroll();
          }}
          onKeyDown={(event) => {
            if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
              beginScroll();
              if (["ArrowUp", "PageUp", "Home"].includes(event.key)) follow.current = "idle";
            }
          }}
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
            style={{ height, minHeight: anchorTarget === undefined ? undefined : `calc(100% + ${anchorTarget}px)` }}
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
                  data-sent={(turn.anchored && virtual.index === latestUserIndex && animated !== turn.count) || undefined}
                  onAnimationEnd={virtual.index === latestUserIndex ? (event) => {
                    if (event.animationName === "sent-message") setAnimated(turn.count);
                  } : undefined}
                  className={`px-6 ${lastEntryRow ? "pb-8" : item.kind === "row" && (item.row.kind === "user" || items[virtual.index + 1]?.kind === "changes") ? "pb-0" : "pb-4"}`}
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
                        threadId={threadId}
                        readOnly={readOnly}
                        harness={thread?.harness}
                        full={expand.detail}
                        stepOpen={isStepOpen}
                        onToggleBlock={onToggleFold}
                        onToggleStep={onToggleFold}
                        waiting={item.block.live ? waiting : null}
                      />
                    ) : item.kind === "subagents" ? (
                      <SubagentNoticeGroup threadId={threadId} group={item.group} forceOpen={finding} />
                    ) : item.kind === "changes" ? (
                      <TurnChanges threadId={threadId} ordinal={item.ordinal} />
                    ) : item.kind === "starting" ? (
                      thread ? (
                        <StartingRow
                          harness={thread.harness}
                          name={harness?.name ?? thread.harness}
                          starting={thread.status === "stopped" || thread.status === "starting"}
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

        <LoadState threadId={threadId} />

        {readOnly ? null : <SelectionQuote threadId={threadId} container={scrollRef} />}

        {atStart ? null : (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 h-[18px]"
            style={{ backgroundImage: "linear-gradient(to top, transparent, var(--background))" }}
          />
        )}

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
                  userScrolling.current = false;
                  follow.current = "latest";
                  const scroller = scrollRef.current;
                  if (scroller !== null) scroller.scrollTop = scroller.scrollHeight;
                  setAtEnd(true);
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

/** Over a conversation that is not here yet: that it is on its way, or why it did not come, with another try. */
function LoadState({ threadId }: { threadId: string }) {
  const held = useAppStore((store) => store.details[threadId] !== undefined);
  const failure = useLoadFailures((failures) => failures[threadId]);
  if (held) return null;
  if (failure === undefined) {
    return (
      <div className="pointer-events-none absolute inset-0 mx-auto max-w-3xl">
        <LoadingRows label="Loading the conversation…" rows={5} />
      </div>
    );
  }
  return (
    <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-xs text-muted-foreground">
      <p>This conversation could not be loaded: {failure}</p>
      <Button size="sm" variant="secondary" onClick={() => void loadThread(threadId)}>
        Try again
      </Button>
    </div>
  );
}
