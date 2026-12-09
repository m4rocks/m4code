import { ChevronDown } from "lucide-react";
import { useState } from "react";

import { cn } from "@/lib/utils";
import { useSelection } from "@/runtime/selection";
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

import { deleteSession } from "./sessionActions";
import {
  buildSessionList,
  type SessionRow as Row,
  type SessionShelf,
  type SessionThread,
} from "./sessionList.logic";
import { SessionRow } from "./SessionRow";
import { SessionShelfRow } from "./SessionShelfRow";
import { useNow } from "./useNow";

type Confirmation = { id: string; title: string };

/** The old app's section heading: a chevron, an uppercase label and the count. */
function SectionHeader({
  label,
  count,
  open,
  onToggle,
}: {
  label: string;
  count: number;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="mt-1 flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-subtle-foreground outline-none transition-colors hover:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
    >
      <ChevronDown aria-hidden className={cn("size-3 shrink-0 transition-transform", !open && "-rotate-90")} />
      <span className="text-[10.5px] font-semibold tracking-[0.08em] uppercase">{label}</span>
      <span className="text-[10.5px] tabular-nums">{count}</span>
    </button>
  );
}

/**
 * The session list: the open session first, then everything else under RECENT, pinned first and newest activity
 * first, each row naming its project. Snoozed and archived sessions keep their folded shelves at the bottom.
 */
export function SessionList({ query = "", projectId = null }: { query?: string; projectId?: string | null }) {
  const projects = useAppStore((state) => state.projects);
  const threads = useAppStore((state) => state.threads);
  const selectedId = useSelection((state) => state.threadId);
  const now = useNow();

  const [recentOpen, setRecentOpen] = useState(true);
  const [childrenOpen, setChildrenOpen] = useState<Record<string, boolean>>({});
  const [shelves, setShelves] = useState<Record<SessionShelf, boolean>>({ snoozed: false, archived: false });
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);

  const rows = buildSessionList(Object.values(threads), now, { childrenOpen, shelves });
  const projectName = (id: string | null) => projects.find((project) => project.id === id)?.name ?? "";

  const matches = (row: { thread: SessionThread }) => {
    if (projectId !== null && row.thread.projectId !== projectId) return false;
    if (query === "") return true;
    const title = row.thread.title.toLowerCase();
    const project = projectName(row.thread.projectId).toLowerCase();
    const cwd = row.thread.cwd.toLowerCase();
    return title.includes(query) || project.includes(query) || cwd.includes(query);
  };

  const threadRows = rows.filter((row): row is Extract<Row, { kind: "thread" }> => row.kind === "thread");
  const shelfRows = rows.filter((row): row is Extract<Row, { kind: "shelf" }> => row.kind === "shelf");
  const visible = threadRows.filter(matches);
  const selected = visible.find((row) => row.thread.id === selectedId);
  const recent = visible.filter((row) => row !== selected);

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
          onToggle={(shelf) => setShelves((previous) => ({ ...previous, [shelf]: !previous[shelf] }))}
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
        ) : visible.length === 0 && query !== "" ? (
          <p className="px-2 py-3 text-[12px] text-subtle-foreground">Nothing matches “{query}”.</p>
        ) : (
          <>
            {selected === undefined ? null : (
              <div className="pb-1">{draw(selected)}</div>
            )}
            {recent.length === 0 ? null : (
              <>
                <SectionHeader label="Recent" count={recent.length} open={recentOpen} onToggle={() => setRecentOpen((open) => !open)} />
                {recentOpen ? <div className="flex flex-col gap-0.5">{recent.map(draw)}</div> : null}
              </>
            )}
            {query === "" ? shelfRows.map(draw) : null}
          </>
        )}
      </div>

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
