import { Search, X } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";

import { api } from "@/runtime/api";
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
import { Input } from "@/ui/input";

import { deleteSession } from "./sessionActions";
import {
  buildSessionList,
  stepSessionId,
  threadRowIds,
  type SessionRow as Row,
  type SessionShelf,
  type SessionThread,
} from "./sessionList.logic";
import { SessionProjectRow } from "./SessionProjectRow";
import { SessionRow } from "./SessionRow";
import { SessionShelfRow } from "./SessionShelfRow";
import { startNewSession } from "./newSession";
import { useNow } from "./useNow";

type Confirmation =
  | { kind: "session"; id: string; title: string }
  | { kind: "project"; id: string; name: string };

/**
 * The session list: every session grouped under its project, pinned first and newest activity first.
 * Working, waiting, failed and finished sessions all stay in one list — only snoozed and archived ones are
 * folded onto the shelves at the bottom.
 */
export function SessionList() {
  const projects = useAppStore((state) => state.projects);
  const threads = useAppStore((state) => state.threads);
  const now = useNow();

  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [childrenOpen, setChildrenOpen] = useState<Record<string, boolean>>({});
  const [shelves, setShelves] = useState<Record<SessionShelf, boolean>>({ snoozed: false, archived: false });
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const rows = buildSessionList(Object.values(threads), now, {
    projects,
    collapsed,
    childrenOpen,
    shelves,
    query,
  });
  const order = threadRowIds(rows);

  // Following the keyboard highlight with the scroll viewport, so arrow keys never walk off screen.
  useEffect(() => {
    if (highlightId === null) return;
    const container = listRef.current;
    if (container === null) return;
    for (const element of container.querySelectorAll<HTMLElement>("[data-session-id]")) {
      if (element.dataset.sessionId === highlightId) {
        element.scrollIntoView({ block: "nearest" });
        break;
      }
    }
  }, [highlightId]);

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = stepSessionId(order, highlightId ?? useSelection.getState().threadId, delta);
      if (next !== null) setHighlightId(next);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const target = highlightId ?? order[0];
      if (target !== undefined) {
        useSelection.getState().select(target);
        setHighlightId(target);
      }
      return;
    }
    if (event.key === "Escape" && query.length > 0) {
      event.preventDefault();
      setQuery("");
      setHighlightId(null);
    }
  };

  const toggleChildren = (id: string) => {
    // A parent with no explicit state follows the default: open while it is still going, folded once settled.
    const settled = threads[id]?.settledAt != null;
    setChildrenOpen((previous) => ({ ...previous, [id]: !(previous[id] ?? !settled) }));
  };

  const renameProject = (id: string, name: string) => {
    setRenamingProjectId(null);
    void api.updateProject(id, { name }).catch((error: unknown) => {
      toast.error("Cannot rename the project", { description: String(error) });
    });
  };

  const confirm = () => {
    const pending = confirmation;
    setConfirmation(null);
    if (pending === null) return;
    if (pending.kind === "session") {
      deleteSession(pending.id);
      return;
    }
    void api.removeProject(pending.id).catch((error: unknown) => {
      toast.error("Cannot remove the project", { description: String(error) });
    });
  };

  const draw = (row: Row) => {
    if (row.kind === "project") {
      return (
        <SessionProjectRow
          key={`project:${row.key}`}
          row={row}
          renaming={row.projectId !== null && renamingProjectId === row.projectId}
          onToggle={(key) => setCollapsed((previous) => ({ ...previous, [key]: !previous[key] }))}
          onNewSession={(projectId) => startNewSession(projectId)}
          onStartRename={(projectId) => setRenamingProjectId(projectId)}
          onCommitRename={renameProject}
          onCancelRename={() => setRenamingProjectId(null)}
          onRequestRemove={(id, name) => setConfirmation({ kind: "project", id, name })}
        />
      );
    }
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
        highlighted={highlightId === row.thread.id}
        renaming={renamingThreadId === row.thread.id}
        onToggleChildren={toggleChildren}
        onStartRename={(thread: SessionThread) => setRenamingThreadId(thread.id)}
        onEndRename={() => setRenamingThreadId(null)}
        onRequestDelete={(thread) =>
          setConfirmation({ kind: "session", id: thread.id, title: thread.title })
        }
      />
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative px-1.5 pb-1">
        <Search
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-3.5 size-3 -translate-y-1/2 text-subtle-foreground"
        />
        <Input
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setHighlightId(null);
          }}
          onKeyDown={onSearchKeyDown}
          placeholder="Filter sessions"
          aria-label="Filter sessions"
          className="h-7 border-transparent bg-inset pr-6 pl-7 text-xs focus-visible:border-input"
        />
        {query.length > 0 && (
          <button
            type="button"
            aria-label="Clear the filter"
            onClick={() => {
              setQuery("");
              setHighlightId(null);
            }}
            className="absolute top-1/2 right-3 -translate-y-1/2 rounded-sm text-subtle-foreground hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
          >
            <X aria-hidden className="size-3" />
          </button>
        )}
      </div>

      <div ref={listRef} aria-label="Sessions" className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-1.5 pb-3">
        {rows.length === 0 ? (
          <p className="px-2 py-3 text-xs text-subtle-foreground">
            {query.length > 0 ? "No session matches." : "Add a project to start a session."}
          </p>
        ) : (
          rows.map(draw)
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
            <AlertDialogTitle>
              {confirmation?.kind === "project"
                ? `Remove ${confirmation.name}?`
                : `Delete ${confirmation?.title ?? "this session"}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmation?.kind === "project"
                ? "Its sessions stay on the host. The project leaves this list."
                : "The conversation and its history are deleted from the host. This cannot be undone."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirm}>
              {confirmation?.kind === "project" ? "Remove" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
