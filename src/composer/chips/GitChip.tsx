import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  FolderGit2,
  GitBranch,
  House,
  MessageSquare,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { notifyFailure } from "@/chat/actions";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { api, type Branches } from "@/runtime/api";
import { lastPathSegment } from "@/lib/path";
import type { WorktreeBase } from "@/protocol/WorktreeBase";
import type { WorktreeInfo } from "@/protocol/WorktreeInfo";
import type { WorktreeList } from "@/protocol/WorktreeList";
import { Command, CommandEmpty, CommandList } from "@/ui/command";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Popover, PopoverTrigger } from "@/ui/popover";
import { Segmented } from "@/ui/segmented";
import { Spinner } from "@/ui/spinner";

import { ComposerChip } from "@/components/ComposerChip";
import { PickerContent, PickerFooter, PickerGroup, PickerRow, PickerSearch } from "@/components/picker";
import { RefreshButton } from "@/components/RefreshButton";

import { nameProblem, removalQuestion, switchQuestion } from "./worktree.logic";
import { inspectRemoval, WorktreeQuestion, type Asking } from "./WorktreeQuestion";

/** Where a new session will start: the project itself (null), an existing worktree's folder, or a new one by name. */
interface WorktreeChoice {
  /** An existing worktree's folder, or the name of a new one. */
  name: string;
  isNew: boolean;
  base: WorktreeBase;
}

/** How long a folder's branches and worktrees stay cached after its last composer closes. */
const KEEP = 30 * 60_000;

const PILL = "inline-flex shrink-0 items-center gap-1 rounded-md bg-foreground/6 px-1.5 text-2xs leading-4.5 text-muted-foreground";

/** A line in a list that is not a choice: what is being read, or why it could not be. */
const NOTE = "px-2.5 py-2 text-2sm text-subtle-foreground";

/** What a new worktree's branch starts from. */
const BASES: readonly { id: WorktreeBase; label: string }[] = [{ id: "main", label: "Default branch" }, { id: "current", label: "Current commit" }];

type Tab = "worktrees" | "branches";

/**
 * The branch & worktree chip, as the GPUI composer had it: the folder's branch and, in a worktree, the worktree's
 * name. Its list switches the folder's branch, moves an open session into another worktree of its project (or a new
 * one), removes worktrees, and before a session starts picks the worktree it starts in.
 */
export function GitChip({
  cwd,
  hostId,
  threadId,
  worktree,
  choice,
  onChoose,
}: {
  /** The folder the session runs in, or the chosen project's; null before there is one. */
  cwd: string | null;
  /** The host that owns `cwd`; null means the active session's host. */
  hostId: string | null;
  /** The open session, which a worktree row moves; null before a session starts. */
  threadId: string | null;
  /** An open session's worktree folder; null when it runs in the main checkout. */
  worktree: string | null;
  /** Before a session starts: the worktree it will start in. */
  choice: WorktreeChoice | null;
  onChoose?: (choice: WorktreeChoice | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<Tab>("worktrees");
  /** The name typed into the new-worktree field; empty means the suggested (or already chosen) name. */
  const [draft, setDraft] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const [base, setBase] = useState<WorktreeBase>(choice?.base ?? "main");
  const [asking, setAsking] = useState<Asking | null>(null);
  const client = useQueryClient();
  // Both lists stay cached per folder. The branch list loads right away so the chip shows the real current branch;
  // the worktree list waits until the picker opens (or the chip already holds a cached answer), so a composer that
  // never opens its menu costs no worktree calls. Opening re-reads both behind the last answer instead of a spinner.
  const branchesKey = ["branches", hostId, cwd];
  const worktreesKey = ["worktrees", hostId, cwd];
  const hasCachedData = (key: readonly unknown[]) => client.getQueryCache().find({ queryKey: [...key] })?.state.data !== undefined;
  const branches = useQuery<Branches>({
    queryKey: branchesKey,
    queryFn: () => api.branches(cwd ?? "", hostId),
    enabled: cwd !== null,
    staleTime: 15_000,
    gcTime: KEEP,
  });
  const worktrees = useQuery<WorktreeList>({
    queryKey: worktreesKey,
    queryFn: () => api.worktrees(cwd ?? "", hostId),
    enabled: cwd !== null && (open || hasCachedData(worktreesKey)),
    staleTime: 15_000,
    gcTime: KEEP,
  });
  /**
   * Draw `change` at once; the returned undo puts the old answer back if the host refuses. A read already on its way
   * (the picker re-reads on open) is cancelled first so it cannot land over the change.
   */
  const patch = async <T,>(key: unknown[], change: (old: T) => T) => {
    await client.cancelQueries({ queryKey: key });
    const before = client.getQueryData<T>(key);
    if (before !== undefined) client.setQueryData<T>(key, change(before));
    return () => {
      if (before !== undefined) client.setQueryData<T>(key, before);
    };
  };
  const current = branches.data?.current ?? null;
  const folder = threadId !== null ? worktree : (choice?.name ?? null);
  const linked = folder === null ? null : threadId === null && choice?.isNew ? `${folder} (new)` : lastPathSegment(folder);
  // Only this folder's lists are re-read; invalidating the host prefix would refetch every other composer's folder.
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: branchesKey }),
      client.invalidateQueries({ queryKey: worktreesKey }),
    ]);
  /** Closes the picker and shows the chip busy while `work` runs, then reads both lists again. */
  const switchWith = async (failure: string, work: () => Promise<void>) => {
    setOpen(false);
    setSwitching(true);
    try {
      await work();
    } catch (cause) {
      notifyFailure(failure, cause);
    } finally {
      setSwitching(false);
      void refresh();
    }
  };

  const switchTo = async (name: string) => {
    if (cwd === null || name === current) return;
    await switchWith(`Could not switch to ${name}`, async () => {
      const undo = await patch<Branches>(branchesKey, (old) => ({ ...old, current: name }));
      try {
        toast.success(await api.switchBranch(cwd, name, false, hostId));
      } catch (cause) {
        undo();
        throw cause;
      }
    });
  };

  /** Moves the open session into `target` (a folder, or a name for a new worktree). */
  const moveSession = async (target: string, label: string, force = false) => {
    if (threadId === null) return;
    await switchWith("Could not switch worktree", async () => {
      const done = await api.switchWorktree(threadId, target, base, force);
      if (done.kind === "uncommitted") {
        setAsking({ ...switchQuestion(done.files, done.from, label), act: () => void moveSession(target, label, true) });
      } else {
        toast.success(done.label === "main checkout" ? "Back in the main checkout" : `Moved to ${done.label}`);
      }
    });
  };

  const pickWorktree = (row: WorktreeInfo) => {
    if (row.missing) {
      toast.error(`The folder of ${row.label} is gone`, { description: "Remove it from the list, or restore the folder." });
      return;
    }
    if (threadId !== null) {
      if (row.current) return setOpen(false);
      void moveSession(row.folder, row.label);
      return;
    }
    setOpen(false);
    onChoose?.(row.main ? null : { name: row.folder, isNew: false, base });
  };

  const typed = draft.trim();
  const typedProblem = nameProblem(typed);
  const suggested = choice?.isNew ? choice.name : worktrees.data?.suggestedName;
  const newName = typed || suggested || "";
  const canCreate = worktrees.data?.cannotCreate === null && typedProblem === null && newName !== "";
  const createNew = () => {
    if (!canCreate) return;
    setDraft("");
    if (threadId !== null) {
      void moveSession(newName, newName);
      return;
    }
    setOpen(false);
    onChoose?.({ name: newName, isNew: true, base });
  };

  const askRemove = async (row: WorktreeInfo) => {
    const main = worktrees.data?.mainCheckout ?? null;
    const left = await inspectRemoval(row.label, row.folder, main, hostId);
    if (left === null) return;
    setOpen(false);
    setAsking({
      ...removalQuestion(left),
      act: () => {
        const hidden = patch<WorktreeList>(worktreesKey, (old) => ({
          ...old,
          worktrees: old.worktrees.filter((other) => other.folder !== row.folder),
        }));
        void api
          .removeWorktree(row.folder, main, left.files > 0, hostId)
          .then((message) => toast.success(message))
          .catch(async (cause: unknown) => {
            (await hidden)();
            notifyFailure(`Could not remove ${row.label}`, cause);
          })
          .finally(() => void refresh());
        if (choice && !choice.isNew && choice.name === row.folder) onChoose?.(null);
      },
    });
  };

  const isChosen = (row: WorktreeInfo) =>
    threadId !== null ? row.current : choice ? !choice.isNew && choice.name === row.folder : row.main;

  const rows = worktrees.data?.worktrees ?? [];
  const chosenRow = rows.find(isChosen) ?? null;
  /** Branches that another worktree has checked out: git won't switch to them here, so their row opens that worktree. */
  const elsewhere = new Map(rows.filter((row) => !row.current && row.branch).map((row) => [row.branch, row]));
  const here = rows.find((row) => row.current);
  const hereLabel = here ? (here.main ? "the main checkout" : here.label) : "this folder";
  const repo = !branches.isError;
  const showing: Tab = repo ? tab : "branches";
  const fetching = branches.isFetching || worktrees.isFetching;

  const tabs = [
    { id: "worktrees", label: "Worktrees", icon: FolderGit2, count: worktrees.data?.worktrees.length },
    { id: "branches", label: "Branches", icon: GitBranch, count: branches.data?.local.length },
  ] as const;
  const [search, none, picked] =
    showing === "worktrees"
      ? ["Search worktrees", "No worktree matches.", chosenRow && `worktree ${chosenRow.folder}`]
      : ["Search branches", "No branch matches.", current && `branch ${current}`];

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) {
            void branches.refetch();
            void worktrees.refetch();
          } else {
            setQuery("");
            setDraft("");
          }
        }}
      >
        <PopoverTrigger asChild disabled={cwd === null}>
          <ComposerChip
            tone="strip"
            aria-label={`Branch: ${current ?? "none"}${linked ? `, worktree ${linked}` : ""}`}
          >
            {switching ? <Spinner className="size-3.5 shrink-0" /> : <GitBranch aria-hidden className="size-3.5 shrink-0" />}
            <span className="max-w-36 truncate">{current ?? (branches.isError ? "No repository" : "Branch")}</span>
            {linked ? (
              <>
                <span className="opacity-60">·</span>
                <FolderGit2 aria-hidden className="size-3 shrink-0 opacity-75" />
                <span className="max-w-28 truncate opacity-85">{linked}</span>
              </>
            ) : null}
            <ChevronDown aria-hidden className="size-3 opacity-70 tight:hidden" />
          </ComposerChip>
        </PopoverTrigger>
        <PickerContent
          className="w-[360px]"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            searchRef.current?.focus();
          }}
        >
          <div className="flex shrink-0 items-center gap-1.5 px-2 pt-2">
            {repo ? (
              <Segmented
                role="tablist"
                label="Show"
                className="flex-1"
                value={showing}
                onPick={(id) => {
                  setTab(id);
                  setQuery("");
                  searchRef.current?.focus();
                }}
                options={tabs.map(({ id, label, icon: Icon, count }) => ({
                  id,
                  label: (
                    <>
                      <Icon aria-hidden />
                      {label}
                      {count !== undefined ? <span className="text-xs tabular-nums opacity-60">{count}</span> : null}
                    </>
                  ),
                }))}
              />
            ) : (
              <span className="flex-1 px-2.5 text-2sm font-medium text-muted-foreground">Branches</span>
            )}
            <RefreshButton label="Refresh" busy={fetching} onRefresh={refresh} className="size-8" />
          </div>

          <Command key={showing} defaultValue={picked ?? undefined} className="min-h-0 flex-1">
            <PickerSearch ref={searchRef} placeholder={search} value={query} onValueChange={setQuery} />
            <CommandList className="min-h-0 flex-1">
              <CommandEmpty className="py-4 text-center text-2sm text-subtle-foreground">{none}</CommandEmpty>
              {showing === "worktrees" ? (
                <PickerGroup>
                  {worktrees.isPending ? <p className={cn(NOTE, "flex items-center gap-2")}><Spinner className="size-3.5" /> Looking at the worktrees…</p> : null}
                  {worktrees.isError ? <p className={NOTE}>{messageOf(worktrees.error)}</p> : null}
                  {rows.map((row) => {
                    const Mark = row.missing ? TriangleAlert : row.main ? House : FolderGit2;
                    return (
                      <PickerRow
                        key={row.folder}
                        value={`worktree ${row.folder}`}
                        keywords={[row.label, row.branch ?? "", row.main ? "main checkout" : ""]}
                        onSelect={() => pickWorktree(row)}
                        className="group/worktree"
                        selected={isChosen(row)}
                        icon={<Mark aria-hidden className={row.missing ? "text-destructive" : undefined} />}
                        title={<span className={cn(row.missing && "line-through opacity-70")}>{row.main ? "Main checkout" : row.label}</span>}
                        badge={row.sessions.length === 0 ? null : (
                          <span title={row.sessions.map((session) => session.title).join("\n")} className={PILL}>
                            <MessageSquare aria-hidden className="size-3 text-current" />
                            {row.sessions.length}
                          </span>
                        )}
                        detail={row.missing ? <span className="text-destructive">Folder missing</span> : (row.branch ?? "detached HEAD")}
                      >
                        {!row.main && !row.current ? (
                          <button
                            type="button"
                            data-touch="off"
                            aria-label={`Remove worktree ${row.label}`}
                            title="Remove worktree"
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation();
                              void askRemove(row);
                            }}
                            className="-my-1 flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 group-hover/worktree:opacity-100 group-data-[selected=true]/worktree:opacity-100 pointer-coarse:size-9 pointer-coarse:opacity-100"
                          >
                            <Trash2 aria-hidden className="size-3.5 text-current" />
                          </button>
                        ) : null}
                      </PickerRow>
                    );
                  })}
                </PickerGroup>
              ) : (
                <PickerGroup>
                  {branches.isError ? <p className={NOTE}>{messageOf(branches.error)}</p> : null}
                  {(branches.data?.local ?? []).map((name) => {
                    const other = elsewhere.get(name);
                    return (
                      <PickerRow
                        key={name}
                        value={`branch ${name}`}
                        onSelect={() => (other ? pickWorktree(other) : void switchTo(name))}
                        icon={<GitBranch aria-hidden />}
                        title={name}
                        selected={name === current}
                      >
                        {other ? (
                          <span
                            title={`Checked out in ${other.main ? "the main checkout" : other.label}; picking it opens that worktree`}
                            className={cn(PILL, "max-w-32")}
                          >
                            <FolderGit2 aria-hidden className="size-3 text-current" />
                            <span className="truncate">{other.main ? "main checkout" : other.label}</span>
                          </span>
                        ) : null}
                      </PickerRow>
                    );
                  })}
                </PickerGroup>
              )}
            </CommandList>
          </Command>

          {showing === "branches" && repo ? (
            <PickerFooter><p className="px-2.5 py-0.5 text-xs text-subtle-foreground">Picking a branch checks it out in {hereLabel}.</p></PickerFooter>
          ) : null}

          {showing === "worktrees" && worktrees.data ? (
            <PickerFooter className="flex flex-col gap-2">
              <div className="flex min-h-7 items-center justify-between gap-2 pl-2.5">
                <span className="text-2sm font-medium text-foreground">New worktree</span>
                {worktrees.data.cannotCreate === null ? (
                  <Segmented
                    role="radiogroup"
                    label="Branch from"
                    value={base}
                    onPick={(value) => {
                      setBase(value);
                      if (choice?.isNew) onChoose?.({ ...choice, base: value });
                    }}
                    options={BASES}
                  />
                ) : null}
              </div>
              {worktrees.data.cannotCreate !== null ? (
                <p className="px-2.5 pb-1 text-xs text-subtle-foreground">{worktrees.data.cannotCreate}</p>
              ) : (
                <>
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      createNew();
                    }}
                  >
                    <Input
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      placeholder={suggested || "name"}
                      aria-label="New worktree name"
                      aria-invalid={typedProblem !== null || undefined}
                      spellCheck={false}
                      autoComplete="off"
                      className="h-9 min-w-0 flex-1 rounded-lg border-0 bg-foreground/5 px-2.5 dark:bg-foreground/5"
                    />
                    <Button type="submit" size="sm" disabled={!canCreate} className="h-9 rounded-lg">
                      {threadId === null ? "Use" : "Move here"}
                    </Button>
                  </form>
                  {typedProblem === null ? null : <p className="px-2.5 text-xs text-destructive">{typedProblem}</p>}
                </>
              )}
            </PickerFooter>
          ) : null}
        </PickerContent>
      </Popover>

      <WorktreeQuestion asking={asking} onClose={() => setAsking(null)} />
    </>
  );
}
