import { useState } from "react";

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

/**
 * The session list: one flat list, pinned first and newest activity first, each row naming its project.
 * Working, waiting, failed and finished sessions all stay in one list — only snoozed and archived ones are
 * folded onto the shelves at the bottom.
 */
export function SessionList() {
  const projects = useAppStore((state) => state.projects);
  const threads = useAppStore((state) => state.threads);
  const now = useNow();

  const [childrenOpen, setChildrenOpen] = useState<Record<string, boolean>>({});
  const [shelves, setShelves] = useState<Record<SessionShelf, boolean>>({ snoozed: false, archived: false });
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);

  const rows = buildSessionList(Object.values(threads), now, { childrenOpen, shelves });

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
        onRequestDelete={(thread) =>
          setConfirmation({ id: thread.id, title: thread.title })
        }
      />
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div aria-label="Sessions" className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-2 pb-3">
        {rows.length === 0 ? (
          <p className="px-2 py-3 text-xs text-subtle-foreground">
            {projects.length === 0 ? "Add a project to start a session." : "No sessions yet."}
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
              {`Delete ${confirmation?.title ?? "this session"}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              The conversation and its history are deleted from the host. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirm}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
