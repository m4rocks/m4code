import { DndContext, PointerSensor, closestCenter, useDraggable, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Fragment, memo, useCallback, useDeferredValue, useMemo, useRef, useState, type ReactNode } from "react";

import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useComposerDraft } from "@/composer/composerDraft";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn, hasKeys, without } from "@/lib/utils";
import { hostOffline, useAppStore, type HostAway } from "@/runtime/store";
import { useSessionChanges } from "@/runtime/sessionChanges";
import { isMac } from "@/shell/commands/keybindings";
import { Collapsible, CollapsibleContent } from "@/ui/collapsible";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/ui/context-menu";
import { ScrollArea } from "@/ui/scroll-area";

import { deleteSession, moveSession, runSessionMenuAction } from "./sessionActions";
import { PinnedGroupSeparator } from "./PinnedGroupSeparator";
import { SessionMenuEntries } from "./SessionMenu";
import { buildSessionMenu } from "./sessionMenu.logic";
import {
  activeSubagentParents,
  buildSessionList,
  dropPlace,
  placementTime,
  sessionStatus,
  type SessionShelf,
  type SessionThread,
  placeName,
} from "./sessionList.logic";
import { SessionRow } from "./SessionRow";
import { SessionShelfRow } from "./SessionShelfRow";
import { SwipeActions } from "./SwipeActions";
import { clockNow, useClock } from "./useClock";
import { useDepartures } from "./useDepartures";
import { useDragToComposer } from "./useDragToComposer";
import { useTrackpadSwipe } from "./useTrackpadSwipe";

/** How long dnd-kit's pointer sensor goes on clearing the page's selection after a drag. */
const SENSOR_RELEASE_MS = 50;

type Confirmation = { id: string; title: string };

const DND_MODIFIERS = [restrictToVerticalAxis, restrictToParentElement];

/** The session row an event landed on, by its `data-session-id`. */
function rowUnder(target: EventTarget): string | null {
  return (target as HTMLElement).closest("[data-session-id]")?.getAttribute("data-session-id") ?? null;
}

/** One draggable session. */
const SortableSession = memo(function SortableSession({
  thread,
  disabled,
  draw,
}: {
  thread: SessionThread;
  disabled: boolean;
  draw: (thread: SessionThread) => ReactNode;
}) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({ id: thread.id, disabled });
  const style =
    transform !== null || transition !== undefined
      ? {
          transform: CSS.Translate.toString(transform),
          transition,
        }
      : undefined;
  return (
    <div
      ref={setNodeRef}
      data-session-group
      style={style}
      className={cn("flex flex-col gap-1 rounded-md", isDragging && "relative z-10 bg-sidebar/95 opacity-90 shadow-sm")}
      {...listeners}
    >
      {draw(thread)}
    </div>
  );
});

/** A shelved session: it has no place to be moved to, but can still be dragged into a message. */
function DraggableSession({ thread, disabled, draw }: { thread: SessionThread; disabled: boolean; draw: (thread: SessionThread) => ReactNode }) {
  const { setNodeRef, listeners } = useDraggable({ id: thread.id, disabled });
  return (
    <div ref={setNodeRef} {...listeners}>
      {draw(thread)}
    </div>
  );
}

/** Over the foot of what scrolls, so its rows dissolve into whatever stands under it: a shelf, or the usage limits. */
function ListFade() {
  return (
    <div
      aria-hidden
      data-list-fade
      className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-[linear-gradient(to_top,var(--sidebar),transparent)]"
    />
  );
}

/**
 * An open shelf's sessions. The Closed shelf grows with every closed session, so it scrolls in a capped box and only
 * draws the rows in view; the cap leaves the live list most of the sidebar, on a phone too.
 */
const ShelfSessions = memo(function ShelfSessions({ threads, fixed, renaming, draw }: {
  threads: SessionThread[];
  /** Rows do not lift: under a finger they swipe, and a drag has nowhere to go. */
  fixed: boolean;
  /** The row whose title is being edited, where a drag selects text. */
  renaming: string | null;
  draw: (thread: SessionThread) => ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: threads.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 78,
    getItemKey: (index) => threads[index]?.id ?? index,
    overscan: 8,
    // Scrolled to the end, the last row stands clear of the fade.
    paddingEnd: 12,
  });
  return (
    <div className="relative">
      <ScrollArea
        viewportRef={scrollRef}
        className="max-h-[min(36dvh,320px)]"
        viewportClassName="overscroll-contain"
      >
        <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((item) => (
            <div
              key={item.key}
              data-index={item.index}
              ref={virtualizer.measureElement}
              className="absolute inset-x-0 top-0 pb-0.5"
              style={{ transform: `translateY(${item.start}px)` }}
            >
              <DraggableSession thread={threads[item.index]!} disabled={fixed || threads[item.index]!.id === renaming} draw={draw} />
            </div>
          ))}
        </div>
      </ScrollArea>
      <ListFade />
    </div>
  );
});

/**
 * The session list: every session in one list that keeps its order, pinned first and then newest started, each row
 * naming its project. Snoozed and closed sessions sit on folded shelves pinned to the foot of the list, one
 * open at a time.
 */
export function SessionList({
  query: typedQuery = "",
  waitingOnly = false,
  onOpenSession,
}: {
  query?: string;
  /** Only the sessions that wait for the user, with the ones they were started from. */
  waitingOnly?: boolean;
  onOpenSession?: () => void;
}) {
  const projects = useAppStore((state) => state.projects);
  const known = useAppStore((state) => state.threads);
  // A session that went on elsewhere is out of the list while its old copy is put away.
  const movedKey = useSessionChanges(({ changing }) => Object.keys(changing).filter((id) => changing[id]!.includes("moved")).join("\u0000"));
  const threads = useMemo(() => (movedKey === "" ? known : movedKey.split("\u0000").reduce(without, known)), [known, movedKey]);
  const threadHosts = useAppStore((state) => state.threadHosts);
  const loaded = useAppStore(
    (state) => state.welcome !== null || hasKeys(state.threads) || state.projects.length > 0,
  );
  const envSignature = useAppStore((state) => {
    const entries = Object.values(state.environments).map(
      (e) => `${e.id}\u0000${e.name}\u0000${e.isLocal ? "1" : "0"}\u0000${hostOffline(e.status) ? e.status : ""}`,
    );
    // Desktops this client is not connected to, whose sessions it lists anyway.
    for (const [id, host] of Object.entries(state.remoteHosts)) {
      entries.push(`${id}\u0000${host.name}\u00000\u0000${host.away ?? ""}`);
    }
    return entries.join("\u0001");
  });
  // Typing in the search box stays responsive while the list filters behind it.
  const query = useDeferredValue(typedQuery);

  const [openShelf, setOpenShelf] = useState<SessionShelf | null>(null);
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  /** The row the right-click menu is open for. One menu serves the whole list rather than one per row. */
  const [menuFor, setMenuFor] = useState<string | null>(null);
  /** A row being moved does not also swipe. */
  const [dragging, setDragging] = useState(false);
  // Under a finger a row lifts to be dragged only after a short hold, so a swipe always scrolls the list; held still a
  // little longer, its menu opens over it (`ContextMenuTrigger`), as a native list lifts an item and then shows its
  // menu, and letting go without moving drops it where it was. A mouse drags as soon as it moves.
  const coarse = useMediaQuery("(pointer: coarse)");
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: coarse ? { delay: 250, tolerance: 8 } : { distance: 6 },
    }),
  );

  const listRef = useRef<HTMLDivElement>(null);
  const { start: startCarry, end: endCarry, stay, preview } = useDragToComposer(listRef);
  useTrackpadSwipe(listRef);
  const modifiers = useMemo(() => [...DND_MODIFIERS, stay], [stay]);

  const projectNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) map.set(project.id, project.name);
    return map;
  }, [projects]);

  const envMeta = useMemo(() => {
    const map = new Map<string, { name: string; isLocal: boolean; away: HostAway | null }>();
    if (envSignature !== "") {
      for (const part of envSignature.split("\u0001")) {
        const [id, name, isLocal, away] = part.split("\u0000");
        if (id !== undefined) {
          map.set(id, { name: name ?? "", isLocal: isLocal === "1", away: away ? (away as HostAway) : null });
        }
      }
    }
    return map;
  }, [envSignature]);

  // The list moves with the clock only when a snooze runs out; each row keeps its own time (`useClock`).
  const placedAt = useClock((now) => placementTime(Object.values(threads), now));
  const activeParentsKey = useMemo(() => [...activeSubagentParents(threads)].sort().join("\u0000"), [threads]);
  const activeParents = useMemo(
    () => new Set(activeParentsKey === "" ? [] : activeParentsKey.split("\u0000")),
    [activeParentsKey],
  );
  const threadList = useDepartures(threads, placedAt);
  const { live, shelves } = useMemo(() => buildSessionList(threadList, placedAt), [threadList, placedAt]);

  const { visible, folded, sortableKey } = useMemo(() => {
    const waits = new Set<string>();
    if (waitingOnly) {
      for (let thread of threadList) {
        if (thread.status !== "needsYou") continue;
        while (thread !== undefined && !waits.has(thread.id)) {
          waits.add(thread.id);
          thread = threads[thread.parentId ?? ""]!;
        }
      }
    }
    const keeps = (thread: SessionThread): boolean => {
      if (waitingOnly && !waits.has(thread.id)) return false;
      if (query === "") return true;
      const owner = threadHosts[thread.id];
      return [
        thread.title,
        placeName(thread, projectNames.get(thread.projectId ?? "")),
        owner ? (envMeta.get(owner)?.name ?? "") : "",
        thread.cwd,
      ].some((text) => text.toLowerCase().includes(query));
    };
    const nextVisible = live.filter(keeps);
    return {
      visible: nextVisible,
      // A folded shelf still shows its header and count, but not in a search; an open one hides from a search that
      // nothing in it answers. Every shelf keeps its matching rows, so the one folding shut still has its content
      // until the height animation ends.
      folded: shelves
        .map(({ shelf, threads }) => ({ shelf, count: threads.length, held: threads.filter(keeps) }))
        .filter(({ shelf, held }) => (query === "" && !waitingOnly) || (shelf === openShelf && held.length > 0)),
      sortableKey: nextVisible.map((thread) => thread.id).join("\u0000"),
    };
  }, [live, shelves, openShelf, query, waitingOnly, threadList, threadHosts, projectNames, envMeta, threads]);
  // The same ids in the same order are the same list to the sortable context, which re-renders every row when it
  // is handed a new array.
  const sortableIds = useMemo(() => (sortableKey === "" ? [] : sortableKey.split("\u0000")), [sortableKey]);

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    const { left, target } = endCarry();
    // Let go beside the list, the drag was never a reorder.
    if (target !== null) {
      // The box takes the caret with the session, and the sensor would clear it again, leaving a focused box that
      // takes no typing. The sensor set its own timer first, so this one runs after it.
      const id = String(active.id);
      window.setTimeout(() => useComposerDraft.getState().insert(target, { kind: "session", id }), SENSOR_RELEASE_MS);
    }
    if (left) return;
    if (!over || active.id === over.id) return;
    const oldIndex = visible.findIndex((thread) => thread.id === active.id);
    const newIndex = visible.findIndex((thread) => thread.id === over.id);
    if (oldIndex === -1 || newIndex === -1) return;
    const reordered = arrayMove(visible, oldIndex, newIndex);
    const moved = reordered[newIndex]!;
    const place = dropPlace(reordered[newIndex - 1], reordered[newIndex + 1]);
    if (!place) return;
    const wasPinned = moved.pinnedAt !== null;
    moveSession(moved.id, place.position, place.pinned !== wasPinned ? place.pinned : undefined);
  };

  const handleEndRename = useCallback(() => setRenamingThreadId(null), []);

  const menuThread = menuFor === null ? undefined : threads[menuFor];
  const onMenuAction = (entryId: string) => {
    if (menuThread === undefined) return;
    if (entryId === "rename") setRenamingThreadId(menuThread.id);
    else if (entryId === "delete") setConfirmation({ id: menuThread.id, title: menuThread.title });
    else runSessionMenuAction(menuThread, entryId);
  };

  const draw = useCallback((thread: SessionThread) => {
    const ownerId = threadHosts[thread.id];
    const owner = ownerId ? envMeta.get(ownerId) : undefined;
    const sessionRow = (
      <SessionRow
        key={thread.id}
        thread={thread}
        status={sessionStatus(thread, activeParents)}
        renaming={renamingThreadId === thread.id}
        projectName={thread.projectId === null ? "" : (projectNames.get(thread.projectId) ?? "")}
        // With one device every row would name the same one.
        hostName={envMeta.size > 1 || owner?.away ? (owner?.name ?? null) : null}
        hostId={ownerId ?? null}
        hostAway={owner?.away ?? null}
        onEndRename={handleEndRename}
        onSelect={onOpenSession}
      />
    );
    // A row also swipes sideways to triage it, under a finger or on a Mac's trackpad; not while its title is edited.
    return (coarse || isMac()) && renamingThreadId !== thread.id ? (
      <SwipeActions key={thread.id} thread={thread} disabled={dragging}>
        {sessionRow}
      </SwipeActions>
    ) : (
      sessionRow
    );
  }, [activeParents, coarse, dragging, envMeta, handleEndRename, onOpenSession, projectNames, renamingThreadId, threadHosts]);

  return (
    <ContextMenu
      onOpenChange={(open) => {
        if (!open) setMenuFor(null);
      }}
    >
      <ContextMenuTrigger
        asChild
        onContextMenu={(event) => {
          // A right-click between rows opens nothing; one on a row opens that row's menu.
          const id = rowUnder(event.target);
          if (!id) {
            event.preventDefault();
            return;
          }
          setMenuFor(id);
        }}
        onPointerDown={(event) => {
          // A long press opens the menu from Radix's own timer, with no context-menu event on the way, so a touch
          // or a pen names its row as it lands.
          if (event.pointerType !== "mouse") setMenuFor(rowUnder(event.target));
        }}
      >
        <div ref={listRef} className="flex h-full min-h-0 flex-1 flex-col">
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={modifiers}
            onDragStart={({ active }) => {
              setDragging(true);
              const id = String(active.id);
              startCarry(id, threads[id]?.title ?? "");
            }}
            onDragEnd={(event) => {
              setDragging(false);
              handleDragEnd(event);
            }}
            onDragCancel={() => {
              setDragging(false);
              endCarry();
            }}
          >
            <div className="relative flex min-h-0 flex-1 flex-col [contain:layout_style]">
              <ScrollArea aria-label="Sessions" className="min-h-0 flex-1" viewportClassName="px-2 pb-2">
                {live.length === 0 && shelves.length === 0 ? (
                  loaded ? (
                    <p className="px-2 py-3 text-2sm text-subtle-foreground">
                      No sessions yet.
                    </p>
                  ) : null
                ) : visible.length === 0 && folded.length === 0 && query !== "" ? (
                  <p className="px-2 py-3 text-2sm text-subtle-foreground">Nothing matches “{query}”.</p>
                ) : (
                <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
                    <div className="flex flex-col gap-1">
                      {visible.map((thread, index) => (
                        <Fragment key={thread.id}>
                          <PinnedGroupSeparator threads={visible} index={index} className={cn("mx-2.5", dragging && "invisible")} />
                          <SortableSession
                            thread={thread}
                            disabled={thread.id === renamingThreadId}
                            draw={draw}
                          />
                        </Fragment>
                      ))}
                    </div>
                  </SortableContext>
                )}
              </ScrollArea>
              <ListFade />
            </div>

            {folded.length === 0 ? null : (
              <div aria-label="Shelves" className="flex shrink-0 flex-col px-2 py-1 [contain:layout_style]">
                {folded.map(({ shelf, count, held }) => {
                  const expanded = shelf === openShelf;
                  return (
                    <Collapsible key={shelf} open={expanded} className="flex min-h-0 flex-col">
                      {/* One shelf open at a time, so the open one can have the room its cap allows. */}
                      <SessionShelfRow
                        shelf={shelf}
                        count={count}
                        expanded={expanded}
                        onToggle={() => setOpenShelf(expanded ? null : shelf)}
                      />
                      <CollapsibleContent className="grid overflow-hidden data-open:animate-shelf-open data-closed:animate-shelf-close">
                        <div className="min-h-0 overflow-hidden">
                          {held.length > 0 ? <ShelfSessions threads={held} fixed={coarse} renaming={renamingThreadId} draw={draw} /> : null}
                        </div>
                      </CollapsibleContent>
                    </Collapsible>
                  );
                })}
              </div>
            )}

          </DndContext>
          {preview}

          {confirmation !== null ? (
            <ConfirmDialog
              title={`Delete ${confirmation.title}?`}
              action="Delete"
              onConfirm={() => deleteSession(confirmation.id)}
              onCancel={() => setConfirmation(null)}
            >
              The conversation and its history are deleted from the host. This cannot be undone.
            </ConfirmDialog>
          ) : null}
        </div>
      </ContextMenuTrigger>
      {menuThread !== undefined ? (
        <ContextMenuContent className="w-52">
          <SessionMenuEntries
            entries={buildSessionMenu(menuThread, clockNow())}
            onAction={onMenuAction}
          />
        </ContextMenuContent>
      ) : null}
    </ContextMenu>
  );
}
