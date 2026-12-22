import { DndContext, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useCallback, useDeferredValue, useMemo, useRef, useState, type ReactNode } from "react";

import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import { hostOffline, useAppStore, type HostAway } from "@/runtime/store";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/ui/context-menu";
import { ScrollArea } from "@/ui/scroll-area";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/ui/alert-dialog";

import { deleteSession, moveSession, runSessionMenuAction } from "./sessionActions";
import { SessionMenuEntries, contextMenuPrimitives } from "./SessionMenu";
import { buildSessionMenu } from "./sessionMenu.logic";
import {
  buildSessionList,
  dropPlace,
  placementTime,
  type SessionRow as Row,
  type SessionShelf,
  type SessionThread,
  type SessionThreadRow,
} from "./sessionList.logic";
import { SessionRow } from "./SessionRow";
import { SessionShelfRow } from "./SessionShelfRow";
import { SwipeActions } from "./SwipeActions";
import { clockNow, useClock } from "./useClock";

type Confirmation = { id: string; title: string };

const DND_MODIFIERS = [restrictToVerticalAxis, restrictToParentElement];

/** The session row an event landed on, by its `data-session-id`. */
function rowUnder(target: EventTarget): string | null {
  return (target as HTMLElement).closest("[data-session-id]")?.getAttribute("data-session-id") ?? null;
}

/** Two renders of a group draw the same rows: the same sessions, at the same depth, folded the same way. */
function sameRows(a: SessionThreadRow[], b: SessionThreadRow[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((row, index) => {
    const other = b[index]!;
    return (
      row.thread === other.thread &&
      row.depth === other.depth &&
      row.childCount === other.childCount &&
      row.childrenOpen === other.childrenOpen
    );
  });
}

/** One draggable root session together with any visible subagent rows tucked beneath it. */
const SortableSessionGroup = memo(
  function SortableSessionGroup({
    id,
    disabled,
    rows,
    draw,
  }: {
    id: string;
    disabled: boolean;
    rows: SessionThreadRow[];
    draw: (row: Row) => ReactNode;
  }) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({ id, disabled });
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
      className={cn("flex flex-col gap-1 rounded-md", isDragging && "relative z-10 mr-2 bg-sidebar/95 opacity-90 shadow-sm")}
      {...listeners}
    >
      {rows.map(draw)}
    </div>
  );
  },
  // A search that keeps a group's rows, or a list rebuilt around it, leaves the group alone.
  (prev, next) =>
    prev.id === next.id && prev.disabled === next.disabled && prev.draw === next.draw && sameRows(prev.rows, next.rows),
);

/**
 * An open shelf's sessions. The Closed shelf grows with every closed session, so it scrolls in a capped box and only
 * draws the rows in view; the cap leaves the live list most of the sidebar, on a phone too.
 */
function ShelfSessions({ rows, draw }: { rows: SessionThreadRow[]; draw: (row: Row) => ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 78,
    getItemKey: (index) => rows[index]?.thread.id ?? index,
    overscan: 8,
  });
  return (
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
            {draw(rows[item.index]!)}
          </div>
        ))}
      </div>
    </ScrollArea>
  );
}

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
  const threads = useAppStore((state) => state.threads);
  const threadHosts = useAppStore((state) => state.threadHosts);
  const loaded = useAppStore(
    (state) => state.welcome !== null || Object.keys(state.threads).length > 0 || state.projects.length > 0,
  );
  const envSignature = useAppStore((state) => {
    const entries = Object.values(state.environments).map(
      (e) => `${e.id}\u0000${e.name}\u0000${e.isLocal ? "1" : "0"}\u0000${hostOffline(e.status) ? "offline" : ""}`,
    );
    // Desktops this client is not connected to, whose sessions it lists anyway.
    for (const [id, host] of Object.entries(state.remoteHosts)) {
      entries.push(`${id}\u0000${host.name}\u00000\u0000${host.away}`);
    }
    return entries.join("\u0001");
  });
  // Typing in the search box stays responsive while the list filters behind it.
  const query = useDeferredValue(typedQuery);

  const [childrenOpen, setChildrenOpen] = useState<Record<string, boolean>>({});
  const [shelves, setShelves] = useState<Record<SessionShelf, boolean>>({
    snoozed: false,
    closed: false,
  });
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

  const threadList = useMemo(() => Object.values(threads), [threads]);
  // The list moves with the clock only when a snooze runs out; each row keeps its own time (`useClock`).
  const placedAt = useClock((now) => placementTime(threadList, now));
  const rows = useMemo(
    () => buildSessionList(threadList, placedAt, { childrenOpen, shelves }),
    [threadList, placedAt, childrenOpen, shelves],
  );

  const { visible, blocks, folded, sortableKey } = useMemo(() => {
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
    const holds = (thread: SessionThread) => {
      if (query === "") return true;
      const title = thread.title.toLowerCase();
      if (title.includes(query)) return true;
      const project = (thread.projectId === null ? "" : (projectNames.get(thread.projectId) ?? "")).toLowerCase();
      if (project.includes(query)) return true;
      const owner = threadHosts[thread.id];
      const device = (owner ? (envMeta.get(owner)?.name ?? "") : "").toLowerCase();
      if (device.includes(query)) return true;
      return thread.cwd.toLowerCase().includes(query);
    };

    const keeps = (thread: SessionThread): boolean => {
      if (waitingOnly && !waits.has(thread.id)) return false;
      let current: SessionThread | undefined = thread;
      const seen = new Set<string>();
      while (current !== undefined && !seen.has(current.id)) {
        if (holds(current)) return true;
        if (query === "") return false;
        seen.add(current.id);
        current = current.parentId === null ? undefined : threads[current.parentId];
      }
      return false;
    };

    // The rows keep the order the logic gave them: the sessions first, then each shelf with the sessions it holds.
    const groups: { shelf: Extract<Row, { kind: "shelf" }>; rows: Row[] }[] = [];
    const top: Row[] = [];
    for (const row of rows) {
      if (row.kind === "shelf") groups.push({ shelf: row, rows: [] });
      else if (groups.length === 0) top.push(row);
      else groups[groups.length - 1]!.rows.push(row);
    }

    const nextVisible = top.filter((row): row is SessionThreadRow =>
      row.kind === "thread" ? keeps(row.thread) : false,
    );
    // Group each top-level session with its visible descendants so dragging a parent moves its subtree together.
    const nextBlocks: { root: SessionThreadRow; rows: SessionThreadRow[] }[] = [];
    for (const row of nextVisible) {
      if (row.depth === 0 || nextBlocks.length === 0) nextBlocks.push({ root: row, rows: [row] });
      else nextBlocks[nextBlocks.length - 1]!.rows.push(row);
    }
    const shelved = groups.map((group) => ({
      shelf: group.shelf,
      rows: group.rows.filter((row): row is SessionThreadRow => row.kind === "thread" && keeps(row.thread)),
    }));
    // A folded shelf still shows its header and count; only a search that nothing in it holds hides it. The logic only
    // lists an open shelf's rows, so a folded one is kept while the search is empty.
    const nextFolded = shelved.filter((group) => (query === "" && !waitingOnly) || group.rows.length > 0);
    return {
      visible: nextVisible,
      blocks: nextBlocks,
      folded: nextFolded,
      sortableKey: nextBlocks.map((block) => block.root.thread.id).join("\u0000"),
    };
  }, [rows, query, waitingOnly, threadList, threadHosts, projectNames, envMeta, threads]);
  // The same ids in the same order are the same list to the sortable context, which re-renders every group when it
  // is handed a new array.
  const sortableIds = useMemo(() => (sortableKey === "" ? [] : sortableKey.split("\u0000")), [sortableKey]);

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const oldIndex = blocks.findIndex((block) => block.root.thread.id === active.id);
    const newIndex = blocks.findIndex((block) => block.root.thread.id === over.id);
    if (oldIndex === -1 || newIndex === -1) return;
    const reordered = arrayMove(blocks, oldIndex, newIndex);
    const moved = reordered[newIndex]!.root.thread;
    const place = dropPlace(reordered[newIndex - 1]?.root.thread, reordered[newIndex + 1]?.root.thread);
    if (!place) return;
    const wasPinned = moved.pinnedAt !== null;
    moveSession(moved.id, place.position, place.pinned !== wasPinned ? place.pinned : undefined);
  };

  const toggleChildren = useCallback((id: string) => {
    // A parent with no explicit state follows the default: open while active, folded once closed.
    const closed = useAppStore.getState().threads[id]?.closedAt != null;
    setChildrenOpen((previous) => ({ ...previous, [id]: !(previous[id] ?? !closed) }));
  }, []);

  const handleStartRename = useCallback((thread: SessionThread) => setRenamingThreadId(thread.id), []);
  const handleEndRename = useCallback(() => setRenamingThreadId(null), []);
  const handleRequestDelete = useCallback(
    (thread: SessionThread) => setConfirmation({ id: thread.id, title: thread.title }),
    [],
  );
  const handleToggleShelf = useCallback(
    (shelf: SessionShelf) =>
      setShelves((previous) => ({ snoozed: false, closed: false, [shelf]: !previous[shelf] })),
    [],
  );

  const menuThread = menuFor === null ? undefined : threads[menuFor];
  const onMenuAction = (entryId: string) => {
    if (menuThread === undefined) return;
    if (entryId === "rename") handleStartRename(menuThread);
    else if (entryId === "delete") handleRequestDelete(menuThread);
    else runSessionMenuAction(menuThread, entryId);
  };

  const confirm = () => {
    const pending = confirmation;
    setConfirmation(null);
    if (pending !== null) deleteSession(pending.id);
  };

  const draw = useCallback((row: Row) => {
    if (row.kind === "shelf") {
      return (
        <SessionShelfRow
          key={`shelf:${row.shelf}`}
          row={row}
          // One shelf open at a time, so the open one can have the room its cap allows.
          onToggle={handleToggleShelf}
        />
      );
    }
    const ownerId = threadHosts[row.thread.id];
    const owner = ownerId ? envMeta.get(ownerId) : undefined;
    const projectName = row.thread.projectId === null ? "" : (projectNames.get(row.thread.projectId) ?? "");
    const sessionRow = (
      <SessionRow
        key={`thread:${row.thread.id}`}
        thread={row.thread}
        depth={row.depth}
        childCount={row.childCount}
        childrenOpen={row.childrenOpen}
        renaming={renamingThreadId === row.thread.id}
        projectName={projectName}
        // With one device every row would name the same one.
        hostName={envMeta.size > 1 || owner?.away ? (owner?.name ?? null) : null}
        isLocalHost={owner?.isLocal ?? false}
        hostAway={owner?.away ?? null}
        onToggleChildren={toggleChildren}
        onEndRename={handleEndRename}
        onSelect={onOpenSession}
      />
    );
    // Under a finger a row also swipes sideways to triage it; not while its title is being edited.
    return coarse && renamingThreadId !== row.thread.id ? (
      <SwipeActions key={`thread:${row.thread.id}`} thread={row.thread} disabled={dragging}>
        {sessionRow}
      </SwipeActions>
    ) : (
      sessionRow
    );
  }, [
    coarse,
    dragging,
    envMeta,
    handleEndRename,
    handleToggleShelf,
    onOpenSession,
    projectNames,
    renamingThreadId,
    threadHosts,
    toggleChildren,
  ]);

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
        <div className="flex h-full min-h-0 flex-1 flex-col">
          <ScrollArea aria-label="Sessions" className="min-h-0 flex-1" viewportClassName="px-2 pb-2">
            {rows.length === 0 ? (
              loaded ? (
                <p className="px-2 py-3 text-[13px] text-subtle-foreground">
                  {projects.length === 0 ? "Add a project to start a session." : "No sessions yet."}
                </p>
              ) : null
            ) : visible.length === 0 && folded.length === 0 && query !== "" ? (
              <p className="px-2 py-3 text-[13px] text-subtle-foreground">Nothing matches “{query}”.</p>
            ) : (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                modifiers={DND_MODIFIERS}
                onDragStart={() => setDragging(true)}
                onDragEnd={(event) => {
                  setDragging(false);
                  handleDragEnd(event);
                }}
                onDragCancel={() => setDragging(false)}
              >
                <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
                  <div className="flex flex-col gap-1">
                    {blocks.map((block) => (
                      <SortableSessionGroup
                        key={block.root.thread.id}
                        id={block.root.thread.id}
                        disabled={
                          blocks.length < 2 || block.rows.some((row) => row.thread.id === renamingThreadId)
                        }
                        rows={block.rows}
                        draw={draw}
                      />
                    ))}
                  </div>
                </SortableContext>
              </DndContext>
            )}
          </ScrollArea>

          {rows.length === 0 || folded.length === 0 ? null : (
            <div aria-label="Shelves" className="flex shrink-0 flex-col px-2 py-1">
              {folded.map((group) => (
                <div key={`shelf:${group.shelf.shelf}`} className="flex min-h-0 flex-col">
                  {draw(group.shelf)}
                  {group.shelf.expanded && group.rows.length > 0 ? <ShelfSessions rows={group.rows} draw={draw} /> : null}
                </div>
              ))}
            </div>
          )}

          {confirmation !== null ? (
            <AlertDialog
              open
              onOpenChange={(open) => {
                if (!open) setConfirmation(null);
              }}
            >
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{`Delete ${confirmation.title}?`}</AlertDialogTitle>
                  <AlertDialogDescription>
                    The conversation and its history are deleted from the host. This cannot be undone.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={confirm}>Delete</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : null}
        </div>
      </ContextMenuTrigger>
      {menuThread !== undefined ? (
        <ContextMenuContent className="w-52">
          <SessionMenuEntries
            entries={buildSessionMenu(menuThread, clockNow())}
            onAction={onMenuAction}
            primitives={contextMenuPrimitives}
          />
        </ContextMenuContent>
      ) : null}
    </ContextMenu>
  );
}
