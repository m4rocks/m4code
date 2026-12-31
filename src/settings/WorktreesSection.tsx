import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderGit2, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { removalQuestion } from "@/composer/chips/worktree.logic";
import { inspectRemoval, WorktreeQuestion, type Asking } from "@/composer/chips/WorktreeQuestion";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import type { StoredWorktree } from "@/protocol/StoredWorktree";
import { api } from "@/runtime/api";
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
  const [asking, setAsking] = useState<Asking | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const remove = (row: StoredWorktree, removing: Promise<string>, failure: string) => {
    setBusy(row.folder);
    void removing
      .then((message) => toast.success(message))
      .catch((cause: unknown) => toast.error(failure, { description: messageOf(cause) }))
      .finally(() => {
        setBusy(null);
        void client.invalidateQueries({ queryKey: key });
        void client.invalidateQueries({ queryKey: ["worktrees", hostId ?? null] });
      });
  };

  const askRemove = async (row: StoredWorktree) => {
    if (row.mainCheckout === null) {
      // Git no longer lists it, so only the folder is left to delete.
      setAsking({
        title: `Delete the folder ${row.name}?`,
        body: "Git no longer lists this worktree, so m4code cannot say what is in it. The folder and everything in it will be deleted.",
        confirm: "Delete",
        danger: true,
        act: () => remove(row, api.deleteUnlistedWorktree(row.folder, hostId), `Could not delete ${row.name}`),
      });
      return;
    }
    setBusy(row.folder);
    const left = await inspectRemoval(row.name, row.folder, row.mainCheckout, hostId);
    setBusy(null);
    if (left === null) return;
    setAsking({
      ...removalQuestion(left),
      act: () => remove(row, api.removeWorktree(row.folder, row.mainCheckout, left.files > 0, hostId), `Could not remove ${row.name}`),
    });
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
            <RefreshCw aria-hidden className={cn(stored.isFetching && "animate-[spin-smooth_0.8s_linear_infinite]")} />
          </Button>
        }
        footnote={
          rows.length === 0
            ? undefined
            : "Worktrees m4code made live in its data folder, outside the repository, so git status never lists them."
        }
      >
        {stored.isPending ? (
          <div className="flex items-center gap-2 px-4 py-3 text-2sm text-subtle-foreground">
            <Spinner className="size-3.5" /> Looking at the disk…
          </div>
        ) : null}
        {stored.isError ? (
          <p className="px-4 py-3 text-2sm text-subtle-foreground">{messageOf(stored.error)}</p>
        ) : null}
        {stored.isSuccess && rows.length === 0 ? (
          <p className="px-4 py-3 text-2sm text-subtle-foreground">
            No worktrees yet. Pick “New worktree” in the branch chip under the message box to work on a branch of its own.
          </p>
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
                    {[row.branch, row.sessions.length > 0 && `${row.sessions.length} session${row.sessions.length === 1 ? "" : "s"}`]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                ) : null}
                <span title={row.folder} className="block truncate font-mono text-xs [direction:rtl] text-left">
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
      <WorktreeQuestion asking={asking} onClose={() => setAsking(null)} />
    </>
  );
}
