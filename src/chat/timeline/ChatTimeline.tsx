import { elementScroll, measureElement, useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownToLine } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { shallow } from "zustand/shallow";
import { useShallow } from "zustand/react/shallow";

import { useNarrow } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import type { Harness } from "@/protocol/Harness";
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { ConfigOption } from "@/protocol/ConfigOption";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { deliverSends, NOTHING_DELIVERED, pendingFor, usePendingSends, type Delivered, type PendingSend } from "@/runtime/pendingSends";
import { loadThread, useLoadFailures } from "@/runtime/details";
import { useSelection } from "@/runtime/selection";
import { useAppStore, type EnvironmentState, type RemoteHost } from "@/runtime/store";
import { registerCommands } from "@/shell/commands/registry";
import { Button } from "@/ui/button";
import { Reveal } from "@/ui/reveal";

import { takesTyping } from "@/lib/typing";
import { cancelQueuedSend, focusComposer, InThread, interruptThread, retryQueuedSend, subscribeTimelineEnd } from "../actions";
import { COLUMN, GUTTER, SCROLLED_GUTTER, TEXT_GUTTER } from "../column";
import { PendingRequestCard, SettledRequestCard } from "../dock/PendingRequests";
import { ownAnswerField } from "../dock/question.logic";
import { parseAnswerMessage, useResolvedRequests, type SettledRequest } from "../dock/resolvedRequests";
import { matchesForFolded } from "../find/find.logic";
import { useFind } from "../find/useFind";
import { FindBar } from "../find/FindBar";
import { withHarnessOptions } from "../message/retry.logic";
import { SelectionQuote } from "../message/SelectionQuote";
import { DockChip, overlayOpen } from "../parts";
import { ActivityBlock } from "./ActivityBlock";
import { timelineItems, type FoldedItem } from "./fold.logic";
import { fadeIn, leavingCard, settleFrom, slideFrom, type LeavingCard } from "./motion";
import { isHiddenPrompt } from "./report.logic";
import { timelineStatus, turnIsRunning } from "./status.logic";
import { SubagentNoticeGroup } from "./SubagentNoticeGroup";
import { AgentMessageRow, NoticeRow, UserMessageRow } from "./TimelineRows";
import type { TimelineRow } from "./timeline.logic";
import { TimelineStatus, TimelineStatusLine } from "./TimelineStatus";

/**
 * The conversation, virtualized so a long session stays smooth.
 *
 * The shape: a list in a 768px column (t3code's, a comfortable line at 15px) with roomy gutters, rows a step apart on
 * the spacing scale (more under the last), an 18px fade at the bottom and a "Jump to latest" pill at the end of the
 * composer's column once the reader leaves the end. The rows are in the order things happened (`fold.logic.ts`), and
 * what is going on now is one status under them, held to the bottom edge when its place is out of view.
 */

// Keep the previous row outside the viewport when a user bubble is anchored (pb-4 below).
const TOP_INSET = 16;
/** How far under the message it answers an unread reply may start for the two to be shown together. */
const WITH_QUESTION = 240;
/** How long the scrollbar stays visible after the last scroll event. */
const SCROLLBAR_VISIBLE_MS = 600;
/** The tail of an iPhone's fling can pause this long between two pixels. Without a move for longer, it is over. */
const FLING_GAP_MS = 150;
/** The longest a sent message is held against a fling: whatever still moves the view then is the reader. */
const FLING_MAX_MS = 2000;

const EMPTY: never[] = [];

type UserRow = Extract<TimelineRow, { kind: "user" }>;
type TimelineItem = FoldedItem | { kind: "settled"; key: string; entry: SettledRequest };

function itemStartIndex(item: FoldedItem): number {
  if (item.kind === "row") return item.row.index;
  if (item.kind === "activity") return item.block.steps[0]?.index ?? Number.MAX_SAFE_INTEGER;
  return item.group.notices[0]?.index ?? Number.MAX_SAFE_INTEGER;
}

/**
 * How tall a row is likely to be before it is drawn. Close enough that opening a conversation draws a screenful of long
 * replies, not the twenty of them that would fit if each were one line.
 */
function estimatedHeight(item: TimelineItem, narrow: boolean): number {
  if (item.kind === "settled") return 56;
  if (item.kind !== "row") return 64;
  const text = item.row.text;
  const wrapWidth = narrow ? 40 : 90;
  let lines = 0;
  for (const line of text.split("\n")) lines += Math.max(1, Math.ceil(line.length / wrapWidth));
  return 40 + lines * 24;
}

interface StepRowProps {
  threadId: string;
  row: TimelineRow;
  checkpoints: Checkpoint[];
  config: ConfigOption[];
  readOnly: boolean;
  streaming: boolean;
  bare: boolean;
}

// The rows are built anew with every entry, so they are compared by what they hold.
const StepRow = memo(
  function StepRow({ row, checkpoints, config, streaming, bare, ...shared }: StepRowProps) {
    switch (row.kind) {
      case "user":
        return <UserMessageRow {...shared} row={row} checkpoints={checkpoints} config={config} />;
      case "agent":
        return <AgentMessageRow {...shared} row={row} streaming={streaming} bare={bare} />;
      case "notice":
        return <NoticeRow row={row} />;
    }
  },
  ({ row: before, ...prev }, { row: after, ...next }) => shallow(prev, next) && shallow(before, after),
);

/**
 * The line under a durable offline send's bubble: where it waits, and the ways to retry or cancel it. The row stays
 * in the outbox until the host accepts it, so cancelling puts the writer's document back rather than losing it.
 */
function QueuedSendNote({ send, environments, remoteHosts }: {
  send: PendingSend;
  environments: Record<string, EnvironmentState>;
  remoteHosts: Record<string, RemoteHost>;
}) {
  const env = send.hostId !== undefined ? environments[send.hostId] : undefined;
  const name = env?.name ?? (send.hostId !== undefined ? remoteHosts[send.hostId]?.name : undefined) ?? "its desktop";
  const open = env?.status === "open" || (send.hostId !== undefined && remoteHosts[send.hostId]?.liveVia !== undefined);
  return (
    <div className="mt-1 flex items-center justify-end gap-2 text-xs text-muted-foreground" data-queued-send={send.commandId}>
      <span title={send.failed ?? undefined}>
        {open ? "Queued — sending…" : `Queued — sends when ${name} reconnects`}
      </span>
      <button
        type="button"
        className="underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
        onClick={() => void retryQueuedSend(send.commandId!)}
      >
        Retry
      </button>
      <button
        type="button"
        className="underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
        onClick={() => void cancelQueuedSend(send.commandId!)}
      >
        Cancel
      </button>
    </div>
  );
}

export function ChatTimeline({
  threadId,
  readOnly = false,
  starting = null,
}: {
  threadId: string;
  readOnly?: boolean;
  /** A new session whose thread the host is still making, with the agent it starts. */
  starting?: { harness: Harness; name: string } | null;
}) {
  const narrow = useNarrow();
  const entries = useAppStore((state) => state.details[threadId]?.entries) ?? EMPTY;
  const entryTimestamps = useAppStore((state) => state.details[threadId]?.entryTimestamps);
  const entryOrigins = useAppStore((state) => state.details[threadId]?.entryOrigins);
  const state = useAppStore((state) => state.details[threadId]?.state) ?? null;
  const thread = useAppStore((store) => store.threads[threadId]);
  const seeded = useAppStore((state) => state.details[threadId]?.seeded === true);
  // A turn waiting on the user is still running: only the host clearing its start says it is over. A copy kept from
  // before this turn (which has no state) does not hold it, and must not show its own last turn as the running one.
  const running = turnIsRunning(thread?.status, state?.turnStartedAt);
  const busy = running && !(seeded && state === null);
  const cwd = thread?.cwd ?? null;
  const waiting = state?.pending[0]?.kind ?? null;
  // The requests just settled here, standing where their cards were until a new turn starts or they are dismissed.
  const settledRequests = useResolvedRequests((store) => (readOnly ? EMPTY : (store.byThread[threadId] ?? EMPTY)));

  /** The steps and blocks the reader opened. */
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  // The same set, kept current by the toggle itself, so the stable `onToggle` does not change identity. `isStepOpen`
  // deliberately changes with `opened`: `ActivityBlock`'s `sameBlock` memo compares props shallowly, so a stable
  // identity would let a toggle skip redrawing the row that just opened.
  const openedRef = useRef(opened);
  const isStepOpen = useCallback((key: string) => opened.has(key), [opened]);
  const spans = state?.turns ?? EMPTY;
  const turnStartedAt = state?.turnStartedAt ?? null;
  const checkpoints = state?.checkpoints ?? EMPTY;
  const liveConfig = state?.config ?? EMPTY;
  const harness = useAppStore((store) => store.harnesses.find((info) => info.harness === thread?.harness));
  const threadEffort = thread?.effort ?? null;
  const threadModel = thread?.model ?? null;
  // A session whose agent is not running has no live config; the retry buttons fall back to the harness's own.
  const config = useMemo(
    () => withHarnessOptions(liveConfig, harness, { effort: threadEffort, model: threadModel }),
    [liveConfig, harness, threadEffort, threadModel],
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollbarTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (scrollbarTimer.current !== null) window.clearTimeout(scrollbarTimer.current);
    },
    [],
  );
  const [atEnd, setAtEnd] = useState(true);
  const [atStart, setAtStart] = useState(true);
  // The same readings, so a scroll that leaves them be does not set state at all.
  const atEndRef = useRef(true);
  const atStartRef = useRef(true);

  // What the user sent that the host has not shown yet goes at the end, as their own messages.
  const pending = usePendingSends(pendingFor(threadId));
  // Durable offline sends draw their own queued line under the bubble, with the ways to retry or cancel them.
  const queuedSends = useMemo(() => {
    const byKey = new Map<string, PendingSend>();
    for (const send of pending) {
      if (send.durable === true && send.commandId !== undefined) byKey.set(`user-${send.id}`, send);
    }
    return byKey;
  }, [pending]);
  const environments = useAppStore((state) => state.environments);
  const remoteHosts = useAppStore((state) => state.remoteHosts);
  const queued = state?.queued ?? EMPTY;
  // A steer the host holds until the agent reads it shows here rather than in the queue dock. A notice m4code steers in
  // for the model (a usage warning) shows as its compact notice row, not as the user's words.
  // Which send each of the host's rows was, by its index. A row takes the key its pending bubble had: under a key of its
  // own the bubble on screen would be thrown away and drawn again, in the middle of fading in.
  const [delivered, setDelivered] = useState<Delivered>(NOTHING_DELIVERED);
  // A steer the host holds until the agent reads it shows here rather than in the queue dock. A notice m4code steers in
  // for the model (a usage warning) shows as its compact notice row, not as the user's words.
  const { settled, waiting: held, inline, next } = useMemo(
    () => deliverSends({
      pending, entries, entryTimestamps, queued, delivered,
      isInline: (message) => busy && message.origin?.kind === "steer" && !isHiddenPrompt(message.text),
    }),
    [pending, entries, entryTimestamps, queued, delivered, busy],
  );
  if (next !== delivered) setDelivered(next);
  useEffect(() => {
    if (settled.size > 0) usePendingSends.getState().remove(threadId, [...settled.keys()]);
    if (held.size > 0) usePendingSends.getState().wait(threadId, held);
  }, [settled, held, threadId]);

  // Drawn after the conversation's own rows: a message sent while a turn runs waits for the host.
  const pendingRows = useMemo<UserRow[]>(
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
  const { items, work } = useMemo(() => {
    const folded = timelineItems(entries, {
      timestamps: entryTimestamps,
      origins: entryOrigins,
      spans,
      running: busy,
      ended,
      turnStartedAt,
      userKeys: (index) => next.keys.get(index)?.key,
      isOpen: (key) => opened.has(key),
      unfoldAll: finding,
    });
    // The running turn's latest work is no row yet: the status shows it.
    const last = folded.map((item) => item.kind === "activity" && item.block.live).lastIndexOf(true);
    const latest = last < 0 ? null : folded.splice(last, 1)[0]!;
    for (const row of pendingRows) folded.push({ kind: "row", key: row.key, row });
    // Once a question's answer is in the conversation, that entry is its card.
    const answers = folded.flatMap((item) => {
      if (item.kind !== "row" || item.row.kind !== "user" || item.row.origin?.kind !== "answer") return [];
      const answer = parseAnswerMessage(item.row.text);
      return answer === null ? [] : [{ title: answer.title, index: item.row.index }];
    });
    const local = settledRequests.filter((entry) => {
      const at = entry.kind !== "question" ? -1
        : answers.findIndex((answer) => answer.index >= entry.afterEntry && answer.title === entry.title.trim().replaceAll("\r\n", "\n"));
      if (at >= 0) answers.splice(at, 1);
      return at < 0;
    });
    if (local.length === 0) {
      return { items: folded as TimelineItem[], work: latest?.kind === "activity" ? latest.block : null };
    }
    const merged: TimelineItem[] = [];
    const remaining = local.sort((a, b) => a.afterEntry - b.afterEntry);
    let cursor = 0;
    for (const item of folded) {
      const start = itemStartIndex(item);
      while (cursor < remaining.length && remaining[cursor]!.afterEntry <= start) {
        const entry = remaining[cursor]!;
        merged.push({ kind: "settled", key: `settled:${entry.id}`, entry });
        cursor += 1;
      }
      merged.push(item);
    }
    while (cursor < remaining.length) {
      const entry = remaining[cursor]!;
      merged.push({ kind: "settled", key: `settled:${entry.id}`, entry });
      cursor += 1;
    }
    return { items: merged, work: latest?.kind === "activity" ? latest.block : null };
  }, [entries, pendingRows, settledRequests, next, spans, entryTimestamps, entryOrigins, busy, ended, turnStartedAt, opened, finding]);

  // Until the host starts the turn (which can take seconds while the agent's CLI loads), the status says so already.
  const lastPending = pendingRows[pendingRows.length - 1];
  const sending = lastPending !== undefined && !lastPending.origin;
  // The status reads only this session's own subagent threads, so a stream in an unrelated session does not redraw the timeline.
  const threads = useAppStore(
    useShallow((store) => {
      const scoped: Record<string, ThreadSummary> = {};
      for (const thread of Object.values(store.threads)) {
        if (thread.parentId === threadId) scoped[thread.id] = thread;
      }
      return scoped;
    }),
  );
  const status = useMemo(
    () => timelineStatus(entries, { spans, running: busy, turnStartedAt, work, sending, waiting, threadId, threads }),
    [entries, spans, busy, turnStartedAt, work, sending, waiting, threadId, threads],
  );
  // A durable send still waiting for its host is not a turn starting: its bubble's own queued line says where it is.
  // One whose host is open is genuinely in flight, and the status says so as before.
  const lastPendingRow = pendingRows[pendingRows.length - 1];
  const lastQueuedSend = lastPendingRow !== undefined ? queuedSends.get(lastPendingRow.key) : undefined;
  const lastQueuedHostOpen =
    lastQueuedSend?.hostId !== undefined ? environments[lastQueuedSend.hostId]?.status === "open" : false;
  const shownStatus =
    status?.phase === "starting" && lastQueuedSend !== undefined && !lastQueuedHostOpen ? null : status;
  const startingAgent = !sending
    ? null
    : thread === undefined
      ? starting
      : thread.status === "stopped" || thread.status === "starting"
        ? { harness: thread.harness, name: harness?.name ?? thread.harness }
        : null;

  // Matches are counted across both rows and activity blocks so Find in Session highlights and scrolls to either.
  const matchedRows = useMemo(() => {
    if (!findOpen) return EMPTY;
    const folded: FoldedItem[] = [];
    const indexMap: number[] = [];
    items.forEach((item, index) => {
      if (item.kind === "settled") return;
      folded.push(item);
      indexMap.push(index);
    });
    return matchesForFolded(folded, findQuery).map((at) => indexMap[at]!);
  }, [findOpen, items, findQuery]);
  const matchKey = matchedRows.join(",");
  const matchCount = matchedRows.length;
  useEffect(() => {
    if (!readOnly) useFind.getState().setCount(matchCount);
  }, [matchCount, readOnly]);

  // Track visible user openers so sending a message anchors that bubble at the top of the viewport, while
  // acknowledging a pending send (same visible count) does not restart the scroll.
  let userCount = 0;
  let latestUserIndex: number | undefined;
  // The last thing the agent said to that message.
  let replyIndex: number | undefined;
  for (const [index, item] of items.entries()) {
    if (item.kind !== "row") continue;
    if (item.row.kind === "agent") replyIndex = index;
    if (item.row.kind !== "user") continue;
    userCount += 1;
    latestUserIndex = index;
    replyIndex = undefined;
  }
  const loaded = entries !== EMPTY;
  // Messages the host's answer adds to a kept copy were sent before it was opened, so they do not slide in.
  const settledIn = loaded && !seeded;
  const [turn, setTurn] = useState({ loaded: settledIn, count: userCount, anchored: !readOnly && pendingRows.length > 0 });
  if (turn.count !== userCount || turn.loaded !== settledIn) {
    const newTurn = !readOnly && userCount > turn.count && (turn.loaded || pendingRows.length > 0);
    setTurn({
      loaded: settledIn,
      count: userCount,
      anchored: newTurn || (turn.anchored && userCount === turn.count),
    });
  }
  const anchor = readOnly ? undefined : latestUserIndex;
  // The sent bubble fades in once per turn: a row remounted by the virtualizer must not play it again. One that was
  // already sent when the conversation opened, as a new session's first message, is simply there.
  const [animated, setAnimated] = useState<number | null>(turn.anchored ? turn.count : null);

  // A virtualizer correction can reach the end too. Only a user scroll or Jump to latest opts into following.
  const follow = useRef<"opening" | "reply" | "sending" | "latest" | "idle">("opening");
  const userScrolling = useRef(false);
  /** When the view last moved. */
  const movedAt = useRef(Number.NEGATIVE_INFINITY);
  /** When the wheel turn going on began, and when it was last heard of. */
  const wheel = useRef({ from: 0, last: Number.NEGATIVE_INFINITY });
  const lastTop = useRef(0);
  /** Holds the view to the end. Where that is counts as the last place seen, so a drag up from it reads as one. */
  const pinToEnd = useCallback(() => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    scroller.scrollTop = scroller.scrollHeight;
    lastTop.current = scroller.scrollTop;
  }, []);

  // A row's new height is heard of just before the frame is painted. The rows under it move in that same frame: a render
  // left for later painted the end of a grown reply over the message after it.
  const observed = useRef(false);
  const [, redraw] = useReducer((count: number) => count + 1, 0);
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
    // While the view is held to the end, or slides to a sent message, the effects below place it. The virtualizer
    // correcting for a measured row as well threw the view to the end in the middle of the slide.
    scrollToFn: (offset, options, instance) => {
      if (follow.current === "idle") elementScroll(offset, options, instance);
    },
    overscan: 6,
    measureElement: (element, entry, instance) => {
      if (entry !== undefined) {
        observed.current = true;
        // Heard, but nothing changed: the next change may come from a render, which cannot be made to draw at once.
        queueMicrotask(() => { observed.current = false; });
      }
      return measureElement(element, entry, instance);
    },
    onChange: () => {
      if (!observed.current) return;
      observed.current = false;
      flushSync(redraw);
    },
  });

  // A row out of view above changes size after it was measured, as when its image arrives. The virtualizer lets that push
  // the text away while the reader scrolls up; here the text stays under the finger whichever way it moves.
  useLayoutEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (row, _delta, instance) => {
      const top = instance.scrollOffset ?? 0;
      return instance.itemSizeCache.has(row.key) ? row.end <= top : row.start < top;
    };
  }, [virtualizer]);

  /**
   * How far the rows are drawn above their place in the layout. An iPhone takes no scroll correction during a touch or
   * its fling, so the virtualizer holds it back and draws the rows shifted by it instead.
   */
  const heldBack = useCallback(() => {
    const drawn = virtualizer.getVirtualItems()[0];
    return drawn === undefined ? 0 : (virtualizer.measurementsCache[drawn.index]?.start ?? drawn.start) - drawn.start;
  }, [virtualizer]);
  /** Where a row is drawn, which is what the scroll position is measured against. */
  const drawnStart = (index: number) => {
    const start = virtualizer.measurementsCache[index]?.start;
    return start === undefined ? undefined : start - heldBack();
  };

  const height = virtualizer.getTotalSize();
  const anchorTop = anchor === undefined ? undefined : drawnStart(anchor);
  const anchorTarget = anchorTop === undefined ? undefined : Math.max(0, anchorTop - TOP_INSET);

  // Where an unread reply is read from: its first line, or the message it answers while that is just above it.
  const replyTop = replyIndex === undefined ? undefined : drawnStart(replyIndex);
  const replyTarget = replyTop === undefined ? undefined
    : anchorTop !== undefined && anchorTarget !== undefined && replyTop - anchorTop <= WITH_QUESTION ? anchorTarget
    : Math.max(0, replyTop - TOP_INSET);
  const unreadReply = useSelection((selection) => (readOnly || selection.threadId !== threadId ? null : selection.unreadReply));
  useLayoutEffect(() => {
    if (unreadReply === null) return;
    userScrolling.current = false;
    follow.current = "reply";
  }, [unreadReply]);
  /** The reader took over: the view stays where they have it. */
  const releaseReply = () => {
    if (follow.current === "reply") follow.current = "idle";
  };
  /** Puts the view where it is being held, if it is: at an unread reply's start, or at the end. */
  const place = useCallback(() => {
    // Another turn began: what it adds must not move the reader off the reply.
    if (follow.current === "reply" && busy) follow.current = "idle";
    const scroller = scrollRef.current;
    // An update can land after the reader moved up and before the scroll event says so.
    if (userScrolling.current && scroller !== null && scroller.scrollTop < lastTop.current - 1
      && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 2) follow.current = "idle";
    if (follow.current === "reply" && replyTarget !== undefined && scroller !== null) {
      scroller.scrollTop = replyTarget;
      lastTop.current = scroller.scrollTop;
    } else if (follow.current !== "idle" && follow.current !== "sending") pinToEnd();
  }, [busy, replyTarget, pinToEnd]);

  // Slide a newly sent user message bubble to the top of the viewport once, keeping the same clock if row
  // measurements above it shift during the slide, and stopping immediately on completion or user scroll.
  // A fling from before the send can outlast the slide: the message is held there until the fling has run out.
  const slide = useRef<{ count: number; from: number; started: number; put: number; flungAt: number } | null>(null);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !turn.anchored || anchorTarget === undefined) {
      slide.current = null;
      // The message it slid to was folded into the host's answer: nothing else would move the view on from here.
      if (follow.current === "sending") follow.current = "latest";
      return;
    }
    if (slide.current?.count !== turn.count) {
      userScrolling.current = false;
      follow.current = "sending";
      slide.current = { count: turn.count, from: scroller.scrollTop, started: performance.now(), put: Number.NEGATIVE_INFINITY, flungAt: movedAt.current };
    }
    if (follow.current !== "sending") return;
    const sliding = slide.current;
    const { from, started } = sliding;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0;
    const move = () => {
      if (follow.current !== "sending") return;
      const now = performance.now();
      if (scroller.scrollTop < sliding.put) sliding.flungAt = now;
      const progress = reduced ? 1 : Math.min(1, (now - started) / 320);
      scroller.scrollTop = anchorTarget + (from - anchorTarget) * (1 - progress) ** 3;
      sliding.put = scroller.scrollTop;
      if (progress < 1 || (now - sliding.flungAt < FLING_GAP_MS && now - started < FLING_MAX_MS)) {
        frame = requestAnimationFrame(move);
      } else {
        follow.current = "latest";
        pinToEnd();
      }
    };
    move();
    return () => cancelAnimationFrame(frame);
  }, [anchorTarget, turn.anchored, turn.count, pinToEnd]);

  const beginScroll = () => {
    // With nothing here yet to scroll, the gesture is the tail of the one that opened the session.
    if (!loaded) return;
    if (!userScrolling.current) lastTop.current = scrollRef.current?.scrollTop ?? 0;
    userScrolling.current = true;
    if (follow.current === "sending") follow.current = "idle";
    releaseReply();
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
  // Whether the status's own place is out of view, when it says its one line at the bottom edge instead.
  // The observer watches the status content itself, not a strip of it: the pinned line must appear only once the
  // in-timeline status has fully left the view, never while any part of it is still on screen.
  const statusPlace = useRef<HTMLDivElement>(null);
  const [statusAway, setStatusAway] = useState(false);
  const hasStatus = shownStatus !== null;
  useEffect(() => {
    const place = statusPlace.current;
    if (place === null || typeof IntersectionObserver === "undefined") return;
    // The last entry is where it is now: a busy page can hear that it left and came back in one call.
    const seen = new IntersectionObserver((changes) => setStatusAway(!changes.at(-1)!.isIntersecting), { root: scrollRef.current, threshold: [0] });
    seen.observe(place);
    return () => seen.disconnect();
  }, [hasStatus]);
  // When a request is waiting, the composer's own notice already says so above the box, so no status strip is pinned over it.
  const pinned = shownStatus !== null && statusAway && waiting === null;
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
                if (atEndRef.current) {
                  atEndRef.current = false;
                  setAtEnd(false);
                }
                scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
              },
            },
          ]),
    [readOnly],
  );

  // Keep the bottom, or an unread reply's start, in view as estimates become measurements, even if the mobile pane
  // starts hidden. A keyboard resize or streaming reply should move only a pinned view.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content || !loaded) return;
    const syncEnd = () => {
      place();
      const endNow = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1;
      if (endNow !== atEndRef.current) {
        atEndRef.current = endNow;
        setAtEnd(endNow);
      }
    };
    syncEnd();
    const sizes = new ResizeObserver(syncEnd);
    sizes.observe(content);
    sizes.observe(scroller);
    return () => sizes.disconnect();
  }, [loaded, place]);

  // Place before paint when virtualized rows grow while the view is held.
  useLayoutEffect(() => {
    if (loaded) place();
  }, [height, loaded, place, unreadReply]);

  // A reader who scrolled up keeps the same line where it is when rows above it join, as they do when notes fold. Rows
  // that only change size are the virtualizer's to correct. The view is held by the message being read, which stays:
  // a work line takes in its neighbours, and a note goes into one. With none of the rows in view left, the line that
  // took one in stands where it was, or at the top when the row began above it.
  const anchors = useRef<{ top: number; rows: { key: unknown; start: number }[] }>({ top: 0, rows: [] });
  const shown = useRef(items);
  const hold = useCallback(() => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    const top = scroller.scrollTop;
    const rank = (item: TimelineItem | undefined) => (item?.kind === "activity" ? 2 : item?.kind === "row" && item.bare === true ? 1 : 0);
    const rows = virtualizer.getVirtualItems().filter((row) => row.end > top && row.start < top + scroller.clientHeight)
      .sort((a, b) => rank(shown.current[a.index]) - rank(shown.current[b.index]))
      .map((row) => ({ key: row.key, start: row.start }));
    anchors.current = { top, rows };
  }, [virtualizer]);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (shown.current !== items && scroller !== null && follow.current === "idle") {
      // The first of the rows in view that is still a row says where the view belongs.
      const still = (key: unknown) => items.findIndex((item) => item.key === key);
      const tookIn = (key: unknown) => items.findIndex((item) =>
        item.kind === "activity" && item.block.steps.some((step) => step.key === key || `work-${step.index}` === key));
      // Where the reader is now, who may have scrolled before the scroll event said so. At the very end it can be the
      // browser that moved the view, as the rows under it got shorter.
      const clamped = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1;
      const top = clamped ? Math.max(anchors.current.top, scroller.scrollTop) : scroller.scrollTop;
      const places = [
        ...anchors.current.rows.map(({ key, start }) => ({ at: still(key), offset: start - top })),
        ...anchors.current.rows.map(({ key, start }) => ({ at: tookIn(key), offset: Math.max(0, start - top) })),
      ];
      for (const { at, offset } of places) {
        const start = drawnStart(at);
        if (start === undefined) continue;
        if (Math.abs(start - offset - scroller.scrollTop) >= 1) {
          scroller.scrollTop = start - offset;
          // Rows this brings near the view are measured before the scroll is heard of, and corrected for from here.
          virtualizer.scrollOffset = scroller.scrollTop + heldBack();
        }
        break;
      }
    }
    shown.current = items;
    hold();
  });

  // An answered request's card turns into the settled one: that takes over its size and place, then moves to its own.
  // Its look is taken as the answer is given, while it is still on the page.
  const leaving = useRef<(LeavingCard & { landed?: boolean }) | null>(null);
  useEffect(() => useResolvedRequests.subscribe((now, before) => {
    if (readOnly || now.byThread[threadId] === before.byThread[threadId]) return;
    const known = new Set(before.byThread[threadId]?.map((entry) => entry.id));
    const settledNow = now.byThread[threadId]?.find((entry) => !known.has(entry.id));
    const card = requestPlace.current?.querySelector<HTMLElement>('[data-pending-request="chat"]');
    leaving.current = settledNow === undefined || !card ? null : leavingCard(settledNow.id, card);
  }), [readOnly, threadId]);
  const requestPlace = useRef<HTMLDivElement>(null);
  /** The rows already on the page, or known to be off it; null until the conversation is here. */
  const known = useRef<ReadonlySet<string> | null>(null);
  const opening = useRef(true);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (leaving.current !== null && performance.now() - leaving.current.at > 500) leaving.current = null;
    const from = leaving.current;
    if (content === null) return;
    const settledCard = from === null ? null : content.querySelector<HTMLElement>(`[data-settled-request="${CSS.escape(from.id)}"]`);
    if (from !== null && settledCard !== null) {
      const row = settledCard.closest<HTMLElement>("[data-index]")!;
      if (from.landed) {
        // Its row has the size now, so this is where it stands.
        slideFrom(settledCard, row, from.top);
        leaving.current = null;
      } else {
        from.landed = true;
        settleFrom(settledCard, from);
        if (statusPlace.current !== null) fadeIn(statusPlace.current, 80);
        // The row takes the size before anything is painted, or the page would end short for one frame and jump.
        virtualizer.resizeItem(Number(row.dataset.index), row.offsetHeight);
      }
    }
    if (!loaded) return;
    const before = known.current;
    if (before?.size === items.length && items.every((item) => before.has(item.key))) return;
    known.current = new Set(items.map((item) => item.key));
    if (before === null) {
      // A conversation that had to be fetched comes in over its skeleton; one that was here is simply there.
      if (!opening.current) fadeIn(content);
      return;
    }
    const gone = shownKinds.current.settled > items.filter((item) => item.kind === "settled").length;
    for (const element of content.querySelectorAll<HTMLElement>("[data-index]")) {
      const item = items[Number(element.dataset.index)];
      if (item === undefined || before.has(item.key) || item.kind === "settled") continue;
      // The user's own message has its entrance, and an answer that was settled here only changes hands.
      if (item.kind === "row" && item.row.kind === "user" && (item.row.origin?.kind !== "answer" || gone)) continue;
      fadeIn(element);
    }
  });
  const shownKinds = useRef({ settled: 0 });
  useLayoutEffect(() => {
    opening.current = false;
    shownKinds.current.settled = items.filter((item) => item.kind === "settled").length;
  }, [items]);

  const onToggle = useCallback((key: string) => {
    const next = new Set(openedRef.current);
    if (!next.delete(key)) next.add(key);
    openedRef.current = next;
    setOpened(next);
  }, []);

  // Esc closes the find bar, or stops the turn.
  useEffect(() => {
    if (readOnly) return;
    const onKey = (event: KeyboardEvent) => {
      const typing = takesTyping(event.target);
      if (event.key === "Escape" && !event.defaultPrevented && useFind.getState().open) {
        event.preventDefault();
        useFind.getState().close();
        return;
      }
      if (event.key === "Escape" && !typing && running && !event.defaultPrevented) {
        // An overlay or dialog that is open owns Escape: it closes (or the pane inside it steps back) instead of
        // stopping the turn behind it.
        if (overlayOpen()) return;
        event.preventDefault();
        void interruptThread(threadId);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [running, readOnly, threadId]);

  const jumpToLatest = useCallback(() => {
    userScrolling.current = false;
    follow.current = "latest";
    pinToEnd();
    if (!atEndRef.current) {
      atEndRef.current = true;
      setAtEnd(true);
    }
  }, [pinToEnd]);

  // A notice above the composer sends the reader here: the waiting request (aligned to its top when taller than the
  // viewport so the question itself is visible, otherwise the end of the conversation), with focus kept off scroll.
  useEffect(() => {
    if (readOnly) return;
    const showPendingCard = () => {
      const scroller = scrollRef.current;
      const card = scroller?.querySelector<HTMLElement>('[data-pending-request="chat"]') ?? null;
      if (scroller !== null && card !== null && card.offsetHeight > scroller.clientHeight - 24) {
        userScrolling.current = false;
        follow.current = "idle";
        const top = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 16;
        scroller.scrollTop = Math.max(0, top);
        lastTop.current = scroller.scrollTop;
        const endNow = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1;
        if (endNow !== atEndRef.current) {
          atEndRef.current = endNow;
          setAtEnd(endNow);
        }
      } else {
        jumpToLatest();
      }
      card?.focus({ preventScroll: true });
    };
    return subscribeTimelineEnd(threadId, () => {
      showPendingCard();
      // On mobile, tapping the notice while the composer is focused can resize the viewport one frame later.
      requestAnimationFrame(showPendingCard);
    });
  }, [readOnly, threadId, jumpToLatest]);

  const jump = (
    // The composer's own column and gutter, so the pill lines up with the box's end rather than the pane's.
    // It rises over the pinned status line by a transform, not `bottom`: a layout property would reflow the page every frame.
    <div className={cn("pointer-events-none flex transition-transform", GUTTER, pinned && "-translate-y-7.5")}>
      <div className="mx-auto flex w-full max-w-3xl justify-end [&>*]:pointer-events-auto">
        <DockChip
          lead={<ArrowDownToLine className="size-3.5" aria-hidden />}
          onClick={jumpToLatest}
        >
          Jump to latest
        </DockChip>
      </div>
    </div>
  );

  return (
    <InThread.Provider value={threadId}>
    <div className="flex min-h-0 flex-1 flex-col">
      {readOnly ? null : <FindBar />}
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={(event) => {
            const scroller = event.currentTarget;
            // Show the scrollbar for the gesture, then hide it once scrolling pauses.
            if (!("scrolling" in scroller.dataset)) scroller.dataset.scrolling = "";
            if (scrollbarTimer.current !== null) window.clearTimeout(scrollbarTimer.current);
            scrollbarTimer.current = window.setTimeout(() => {
              scrollbarTimer.current = null;
              delete scroller.dataset.scrolling;
            }, SCROLLBAR_VISIBLE_MS);
            const top = scroller.scrollTop;
            const distance = scroller.scrollHeight - top - scroller.clientHeight;
            // Only moving up leaves the end: a reply growing under the finger puts it further away as well.
            // Do not gate leaving the end on `userScrolling` alone so iOS momentum scrolling after finger lift
            // can never be yanked back to the bottom. The slide to a sent message is not the reader's: a fling from
            // before the send, or rows measured shorter on the way, must not end it. A new gesture does (`beginScroll`).
            if (userScrolling.current && distance <= 1) follow.current = "latest";
            else if (follow.current !== "sending" && top < lastTop.current - 1 && distance > 2) follow.current = "idle";
            lastTop.current = top;
            movedAt.current = performance.now();
            hold();
            const endNow = distance <= 1;
            if (endNow !== atEndRef.current) {
              atEndRef.current = endNow;
              setAtEnd(endNow);
            }
            const startNow = top <= 1;
            if (startNow !== atStartRef.current) {
              atStartRef.current = startNow;
              setAtStart(startNow);
            }
          }}
          onScrollEnd={() => { userScrolling.current = false; }}
          onWheel={(event) => {
            // A sideways turn scrolls a table or code, not the conversation.
            if (!loaded || event.deltaY === 0) return;
            // When it was turned, not when a page busy drawing the message got to it.
            const turnedAt = event.timeStamp;
            if (turnedAt - wheel.current.last >= FLING_GAP_MS) wheel.current.from = turnedAt;
            wheel.current.last = turnedAt;
            // A trackpad goes on turning after the fingers left it: a turn from before the send does not stop its slide.
            if (follow.current === "sending" && slide.current !== null && wheel.current.from < slide.current.started) return;
            if (event.deltaY > 0 && atEnd) follow.current = "latest";
            else {
              beginScroll();
              if (event.deltaY < 0) follow.current = "idle";
            }
          }}
          onTouchStart={beginScroll}
          onTouchMove={beginScroll}
          onPointerDown={(event) => {
            releaseReply();
            if (loaded && event.pointerType === "mouse" && event.target === event.currentTarget) {
              beginScroll();
              if (follow.current === "opening") follow.current = "idle";
            }
          }}
          onKeyDown={(event) => {
            releaseReply();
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
                  // A click inside a waiting request works that request; it must not pull the caret into the box.
                  if (target?.closest("[data-pending-request]") !== null) return;
                  if (target?.closest("button, a, input, textarea, select, [role=button], [role=menu]") !== null) return;
                  if ((window.getSelection()?.toString() ?? "").length > 0) return;
                  focusComposer();
                }
          }
          // The virtualizer places the rows and keeps the view still when one above it changes size; the browser's own
          // scroll anchoring would correct the same change a second time.
          className="scroll-thin scroll-auto-hide h-full md:[scrollbar-gutter:stable_both-edges]! overflow-y-auto [overflow-anchor:none]"
        >
          <div
            ref={contentRef}
            className="flex w-full flex-col"
            style={{ minHeight: anchorTarget === undefined ? undefined : `calc(100% + ${anchorTarget}px)` }}
          >
          <div className="relative w-full shrink-0" style={{ height }}>
            {virtualizer.getVirtualItems().map((virtual) => {
              const item = items[virtual.index]!;
              const lastEntryRow = virtual.index === items.length - 1 && shownStatus === null;
              // Home's starting view carries its own waiting notice, so the bubble there goes without this line.
              const queuedSend = item.kind === "row" && starting === null ? queuedSends.get(item.key) : undefined;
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
                  className={`${SCROLLED_GUTTER} ${lastEntryRow ? "pb-8" : item.kind === "row" && item.row.kind === "user" && item.row.origin?.kind !== "answer" ? "pb-0" : "pb-2"}`}
                >
                  <div className={matchedRows.includes(virtual.index) ? `${COLUMN} rounded-sm bg-card` : COLUMN}>
                    {item.kind === "settled" ? (
                      <SettledRequestCard threadId={threadId} entry={item.entry} />
                    ) : item.kind === "activity" ? (
                      <ActivityBlock
                        block={item.block}
                        cwd={cwd}
                        threadId={threadId}
                        readOnly={readOnly}
                        harness={thread?.harness}
                        stepOpen={isStepOpen}
                        onToggle={onToggle}
                      />
                    ) : item.kind === "subagents" ? (
                      <SubagentNoticeGroup threadId={threadId} group={item.group} forceOpen={finding} />
                    ) : (
                      <StepRow
                        threadId={threadId}
                        row={item.row}
                        streaming={item.streaming === true}
                        bare={item.bare === true}
                        checkpoints={item.row.kind === "user" ? checkpoints : EMPTY}
                        config={item.row.kind === "user" ? config : EMPTY}
                        readOnly={readOnly}
                      />
                    )}
                    {queuedSend !== undefined ? (
                      <QueuedSendNote send={queuedSend} environments={environments} remoteHosts={remoteHosts} />
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
          <Reveal>{shownStatus === null ? null : (
            <div className={cn("relative shrink-0 pb-5", SCROLLED_GUTTER)}>
              <div ref={statusPlace} className={COLUMN}>
                <TimelineStatus status={shownStatus} cwd={cwd} threadId={threadId} harness={thread?.harness ?? starting?.harness} starting={startingAgent} readOnly={readOnly} stepOpen={isStepOpen} onToggle={onToggle} />
              </div>
            </div>
          )}</Reveal>
          <div ref={requestPlace}>
          {/* One answered here is taken over by its settled card at once; one answered elsewhere closes. */}
          <Reveal key={settledRequests.length}>{readOnly || state === null || state.pending.length === 0 ? null : (
            // What the turn is waiting on stands at the end of the conversation so it scrolls away cleanly.
            <div className={cn("relative shrink-0 pb-5", SCROLLED_GUTTER)}>
              <div className={cn(COLUMN, "flex flex-col gap-2")}>
                <PendingRequestCard
                  threadId={threadId}
                  requests={state.pending}
                  inline
                  answeredBelow={ownAnswerField(state.pending[0]) !== null}
                />
              </div>
            </div>
          )}</Reveal>
          </div>
          </div>
        </div>

        <LoadState threadId={threadId} sending={pendingRows.length > 0} />

        {readOnly ? null : <SelectionQuote threadId={threadId} container={scrollRef} />}

        {atStart ? null : (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 h-4"
            style={{ backgroundImage: "linear-gradient(to top, transparent, var(--background))" }}
          />
        )}

        {/* The old app's fade: content dissolves into the strip above the message box. */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 bottom-0 z-20 h-4"
          style={{ backgroundImage: "linear-gradient(to bottom, transparent, var(--background))" }}
        />

        {/* Over the text, so nothing moves as it comes and goes; the reader can scroll any line clear of it. */}
        <Reveal fade className={cn("absolute inset-x-0 bottom-0 z-20 bg-background pb-0.5 before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-3 before:bg-linear-to-t before:from-background", TEXT_GUTTER)}>
          {pinned ? (
            <div className={COLUMN}>
              <TimelineStatusLine status={shownStatus!} cwd={cwd} starting={startingAgent} onClick={jumpToLatest} />
            </div>
          ) : null}
        </Reveal>

        <Reveal fade className="pointer-events-none absolute inset-x-0 bottom-2.5 z-20">
          {atEnd || waiting !== null ? null : jump}
        </Reveal>
      </div>
    </div>
    </InThread.Provider>
  );
}

/**
 * Over a conversation that is not here yet: that it is on its way, or why it did not come, with another try. The first
 * message of a new session is on screen before the host answers, and nothing is drawn over it.
 */
function LoadState({ threadId, sending }: { threadId: string; sending: boolean }) {
  const held = useAppStore((store) => store.details[threadId] !== undefined);
  const failure = useLoadFailures((failures) => failures[threadId]);
  if (held || (sending && failure === undefined)) return null;
  if (failure === undefined) {
    return (
      // Where the conversation's end will be: a message, its turn and the reply, in the timeline's own column.
      <div role="status" className={cn("pointer-events-none absolute inset-0 overflow-hidden pt-4 motion-safe:animate-in motion-safe:fade-in motion-safe:motion-delay-150 motion-safe:fill-mode-backwards", TEXT_GUTTER)}>
        <span className="sr-only">Loading the conversation…</span>
        <div aria-hidden className={`${COLUMN} flex flex-col gap-4 [&_*]:shrink-0 motion-safe:[&_[data-bone]]:animate-pulse`}>
          <div data-bone className="h-11 w-3/5 self-end rounded-2xl bg-muted" />
          <div data-bone className="mt-6 h-3.5 w-28 rounded-full bg-muted/70" />
          <div className="flex flex-col gap-2.5 pt-1">
            {["w-full", "w-[94%]", "w-[97%]", "w-2/5"].map((width) => (
              <div key={width} data-bone className={`h-3.5 rounded-full bg-muted/70 ${width}`} />
            ))}
          </div>
        </div>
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
