import { DndContext, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { useAppStore } from "@/runtime/store";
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

import { deleteSession, moveSession } from "./sessionActions";
import {
  buildSessionList,
  dropPlace,
  type SessionRow as Row,
  type SessionShelf,
  type SessionThread,
  type SessionThreadRow,
} from "./sessionList.logic";
import { SessionRow } from "./SessionRow";
import { SessionShelfRow } from "./SessionShelfRow";
import { useNow } from "./useNow";

type Confirmation = { id: string; title: string };

/** One draggable root session together with any visible subagent rows tucked beneath it. */
function SortableSessionGroup({
  id,
  disabled,
  children,
}: {
  id: string;
  disabled: boolean;
  children: ReactNode;
}) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({ id, disabled });
  const style = {
    transform: CSS.Translate.toString(transform),
    transition,
  };
  return (
    <div
      ref={setNodeRef}
      style={style}
      className={cn("flex flex-col gap-0.5 rounded-md", isDragging && "relative z-10 bg-sidebar/95 opacity-90 shadow-sm")}
      {...listeners}
    >
      {children}
    </div>
  );
}

/**
 * An open shelf's sessions. The Done shelf grows with every finished session, so it scrolls in a capped box and only
 * draws the rows in view; the cap leaves the live list most of the sidebar, on a phone too.
 */
function ShelfSessions({ rows, draw }: { rows: SessionThreadRow[]; draw: (row: Row) => ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 30,
    getItemKey: (index) => rows[index]?.thread.id ?? index,
    overscan: 8,
  });
  return (
    <div ref={scrollRef} className="max-h-[min(36dvh,320px)] overflow-x-hidden overflow-y-auto overscroll-contain">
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
    </div>
  );
}

/**
 * The session list: every session in one list that keeps its order, pinned first and then newest started, each row
 * naming its project. Done, snoozed and archived sessions sit on folded shelves pinned to the foot of the list, one
 * open at a time.
 */
export function SessionList({
  query = "",
  projectId = null,
  hostId = null,
  onOpenSession,
}: {
  query?: string;
  projectId?: string | null;
  hostId?: string | null;
  onOpenSession?: () => void;
}) {
  const projects = useAppStore((state) => state.projects);
  const threads = useAppStore((state) => state.threads);
  const threadHosts = useAppStore((state) => state.threadHosts);
  const environments = useAppStore((state) => state.environments);
  const now = useNow();

  const [childrenOpen, setChildrenOpen] = useState<Record<string, boolean>>({});
  const [shelves, setShelves] = useState<Record<SessionShelf, boolean>>({
    done: false,
    snoozed: false,
    archived: false,
  });
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const rows = buildSessionList(Object.values(threads), now, { childrenOpen, shelves });
  const projectName = (id: string | null) => projects.find((project) => project.id === id)?.name ?? "";
  const hostNameOf = (id: string) => {
    const owner = threadHosts[id];
    return owner ? (environments[owner]?.name ?? "") : "";
  };

  const holds = (thread: SessionThread) => {
    if (hostId !== null && threadHosts[thread.id] !== hostId) return false;
    if (projectId !== null && thread.projectId !== projectId) return false;
    return query === "" || names(thread);
  };

  const names = (thread: SessionThread) => {
    const title = thread.title.toLowerCase();
    const project = projectName(thread.projectId).toLowerCase();
    const device = hostNameOf(thread.id).toLowerCase();
    return (
      title.includes(query) ||
      project.includes(query) ||
      device.includes(query) ||
      thread.cwd.toLowerCase().includes(query)
    );
  };

  /**
   * A row stays while it or one of its ancestors holds: a matching child under a parent that does not match would be
   * read as a session at the top of the list, and the tree would come apart.
   */
  const keeps = (thread: SessionThread): boolean => {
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
    else groups[groups.length - 1].rows.push(row);
  }

  const visible = top.filter((row): row is SessionThreadRow =>
    row.kind === "thread" ? keeps(row.thread) : false,
  );
  // Group each top-level session with its visible descendants so dragging a parent moves its subtree together.
  const blocks: { root: SessionThreadRow; rows: SessionThreadRow[] }[] = [];
  for (const row of visible) {
    if (row.depth === 0 || blocks.length === 0) blocks.push({ root: row, rows: [row] });
    else blocks[blocks.length - 1]!.rows.push(row);
  }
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
  const shelved = groups.map((group) => ({
    shelf: group.shelf,
    rows: group.rows.filter((row): row is SessionThreadRow => row.kind === "thread" && keeps(row.thread)),
  }));
  // A folded shelf still shows its header and count; only a search that nothing in it holds hides it. The logic only
  // lists an open shelf's rows, so a folded one is kept while the search is empty.
  const folded = shelved.filter((group) => query === "" || group.rows.length > 0);

  const toggleChildren = (id: string) => {
    // A parent with no explicit state follows the default: open while it is still going, folded once settled.
    const settled = threads[id]?.settledAt != null;
    setChildrenOpen((previous) => ({ ...previous, [id]: !(previous[id] ?? !settled) }));
  };

  const confirm = () => {
    const pending = confirmation;
    setConfirmation(null);
    if (pending !== null) deleteSession(pending.id);
  };

  const draw = (row: Row) => {
    if (row.kind === "shelf") {
      return (
        <SessionShelfRow
          key={`shelf:${row.shelf}`}
          row={row}
          // One shelf open at a time, so the open one can have the room its cap allows.
          onToggle={(shelf) =>
            setShelves((previous) => ({ done: false, snoozed: false, archived: false, [shelf]: !previous[shelf] }))
          }
        />
      );
    }
    return (
      <SessionRow
        key={`thread:${row.thread.id}`}
        thread={row.thread}
        now={now}
        depth={row.depth}
        childCount={row.childCount}
        childrenOpen={row.childrenOpen}
        renaming={renamingThreadId === row.thread.id}
        onToggleChildren={toggleChildren}
        onStartRename={(thread: SessionThread) => setRenamingThreadId(thread.id)}
        onEndRename={() => setRenamingThreadId(null)}
        onRequestDelete={(thread) => setConfirmation({ id: thread.id, title: thread.title })}
        onSelect={onOpenSession}
      />
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div aria-label="Sessions" className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-2 pb-2">
        {rows.length === 0 ? (
          <p className="px-2 py-3 text-[12px] text-subtle-foreground">
            {projects.length === 0 ? "Add a project to start a session." : "No sessions yet."}
          </p>
        ) : visible.length === 0 && folded.length === 0 && query !== "" ? (
          <p className="px-2 py-3 text-[12px] text-subtle-foreground">Nothing matches “{query}”.</p>
        ) : (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[restrictToVerticalAxis, restrictToParentElement]}
            onDragEnd={handleDragEnd}
          >
            <SortableContext items={blocks.map((block) => block.root.thread.id)} strategy={verticalListSortingStrategy}>
              <div className="flex flex-col gap-0.5">
                {blocks.map((block) => (
                  <SortableSessionGroup
                    key={block.root.thread.id}
                    id={block.root.thread.id}
                    disabled={
                      blocks.length < 2 || block.rows.some((row) => row.thread.id === renamingThreadId)
                    }
                  >
                    {block.rows.map(draw)}
                  </SortableSessionGroup>
                ))}
              </div>
            </SortableContext>
          </DndContext>
        )}
      </div>

      {rows.length === 0 || folded.length === 0 ? null : (
        <div aria-label="Shelves" className="flex shrink-0 flex-col border-t border-border px-2 py-1">
          {folded.map((group) => (
            <div key={`shelf:${group.shelf.shelf}`} className="flex min-h-0 flex-col">
              {draw(group.shelf)}
              {group.shelf.expanded && group.rows.length > 0 ? <ShelfSessions rows={group.rows} draw={draw} /> : null}
            </div>
          ))}
        </div>
      )}

      <AlertDialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmation(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Delete ${confirmation?.title ?? "this session"}?`}</AlertDialogTitle>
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
    </div>
  );
}
