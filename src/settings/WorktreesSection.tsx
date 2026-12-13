import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderGit2, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { removalQuestion, type Question } from "@/composer/chips/worktree.logic";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import type { StoredWorktree } from "@/protocol/StoredWorktree";
import { api } from "@/runtime/api";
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
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Spinner } from "@/ui/spinner";

import { SettingRow, SettingsSection } from "./rows";

/**
 * The worktrees m4code made, as the GPUI app's Worktrees page listed them: every folder in its data folder, looked
 * at on disk each time the page opens, each with the question that says what removing it throws away.
 */
export function WorktreesSection({ hostId }: { hostId?: string | null }) {
  const client = useQueryClient();
  const key = ["storedWorktrees", hostId ?? null];
  const stored = useQuery<StoredWorktree[]>({
    queryKey: key,
    queryFn: () => api.storedWorktrees(hostId),
    staleTime: 0,
  });
  const [asking, setAsking] = useState<(Question & { act: () => void }) | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const done = (promise: Promise<string>, failure: string) =>
    promise
      .then((message) => toast.success(message))
      .catch((cause: unknown) => toast.error(failure, { description: messageOf(cause) }))
      .finally(() => {
        setBusy(null);
        void client.invalidateQueries({ queryKey: key });
        void client.invalidateQueries({ queryKey: ["worktrees", hostId ?? null] });
      });

  const askRemove = async (row: StoredWorktree) => {
    if (row.mainCheckout === null) {
      // Git no longer lists it, so only the folder is left to delete.
      setAsking({
        title: `Delete the folder ${row.name}?`,
        body: "Git no longer lists this worktree, so m4code cannot say what is in it. The folder and everything in it will be deleted.",
        confirm: "Delete",
        danger: true,
        act: () => {
          setBusy(row.folder);
          void done(api.deleteUnlistedWorktree(row.folder, hostId), `Could not delete ${row.name}`);
        },
      });
      return;
    }
    setBusy(row.folder);
    try {
      const left = await api.inspectWorktree(row.folder, row.mainCheckout, hostId);
      setBusy(null);
      if (left.running) {
        toast.error(`“${left.running.title}” is in ${row.name}`, {
          description: "Switch it to another worktree, or stop it, first.",
        });
        return;
      }
      setAsking({
        ...removalQuestion(left),
        act: () => {
          setBusy(row.folder);
          void done(api.removeWorktree(row.folder, row.mainCheckout, left.files > 0, hostId), `Could not remove ${row.name}`);
        },
      });
    } catch (cause) {
      setBusy(null);
      toast.error(`Could not look at ${row.name}`, { description: messageOf(cause) });
    }
  };

  const rows = stored.data ?? [];
  return (
    <>
      <SettingsSection
        title="Worktrees"
        action={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Look again"
            title="Look again"
            onClick={() => void stored.refetch()}
          >
            <RefreshCw aria-hidden className={cn(stored.isFetching && "animate-spin")} />
          </Button>
        }
        footnote={
          stored.isPending
            ? undefined
            : rows.length === 0
              ? "No worktrees yet. Pick “New worktree” in the branch chip under the message box to work on a branch of its own."
              : "Worktrees m4code made live in its data folder, outside the repository, so git status never lists them."
        }
      >
        {stored.isPending ? (
          <div className="flex items-center gap-2 px-4 py-3 text-[13px] text-subtle-foreground md:px-6">
            <Spinner className="size-3.5" /> Looking at the disk…
          </div>
        ) : null}
        {stored.isError ? (
          <p className="px-4 py-3 text-[13px] text-subtle-foreground md:px-6">{messageOf(stored.error)}</p>
        ) : null}
        {rows.map((row) => (
          <SettingRow
            key={row.folder}
            label={
              <span className="flex min-w-0 items-center gap-1.5">
                <FolderGit2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{row.name}</span>
                {row.mainCheckout === null ? <Badge variant="outline">not listed by git</Badge> : null}
              </span>
            }
            description={
              <>
                {row.branch || row.sessions.length > 0 ? (
                  <span className="block truncate">
                    {[
                      row.branch,
                      row.sessions.length > 0
                        ? `${row.sessions.length} session${row.sessions.length === 1 ? "" : "s"}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                ) : null}
                <span title={row.folder} className="block truncate font-mono text-[11.5px] [direction:rtl] text-left">
                  {/* Truncates from the start, so the worktree's own folder name stays visible. */}
                  <bdi>{row.folder}</bdi>
                </span>
              </>
            }
            control={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove ${row.name}`}
                title="Remove"
                disabled={busy === row.folder}
                onClick={() => void askRemove(row)}
                className="hover:text-destructive"
              >
                {busy === row.folder ? <Spinner className="size-3.5" /> : <Trash2 aria-hidden />}
              </Button>
            }
          />
        ))}
      </SettingsSection>
      {asking !== null ? (
        <AlertDialog
          open
          onOpenChange={(next) => {
            if (!next) setAsking(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{asking.title}</AlertDialogTitle>
              <AlertDialogDescription>{asking.body}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant={asking.danger ? "destructive" : undefined}
                onClick={() => {
                  const act = asking.act;
                  setAsking(null);
                  act();
                }}
              >
                {asking.confirm}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </>
  );
}
