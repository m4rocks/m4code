import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  FolderGit2,
  GitBranch,
  House,
  MessageSquare,
  Plus,
  RefreshCw,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { api, type Branches } from "@/runtime/api";
import { lastPathSegment } from "@/lib/path";
import type { WorktreeBase } from "@/protocol/WorktreeBase";
import type { WorktreeInfo } from "@/protocol/WorktreeInfo";
import type { WorktreeList } from "@/protocol/WorktreeList";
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
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/ui/command";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { Spinner } from "@/ui/spinner";

import { ComposerChip } from "@/components/ComposerChip";

import { nameProblem, removalQuestion, switchQuestion, type Question } from "./worktree.logic";

/** Where a new session will start: the project itself (null), an existing worktree's folder, or a new one by name. */
export interface WorktreeChoice {
  /** An existing worktree's folder, or the name of a new one. */
  name: string;
  isNew: boolean;
  base: WorktreeBase;
}

/** A question the chip is asking, and what confirming it does. */
interface Asking extends Question {
  act: () => void;
}

/** How long a folder's branches and worktrees stay cached after its last composer closes. */
const KEEP = 30 * 60_000;

const BASE_LABEL: Record<WorktreeBase, string> = { main: "Default branch", current: "Current commit" };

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
  disabled,
  compact = false,
}: {
  /** The folder the session runs in, or the chosen project's; null before there is one. */
  cwd: string | null;
  /** The host that owns `cwd`; defaults to the active session's host. */
  hostId?: string | null;
  /** The open session, which a worktree row moves; null before a session starts. */
  threadId: string | null;
  /** An open session's worktree folder; null when it runs in the main checkout. */
  worktree: string | null;
  /** Before a session starts: the worktree it will start in. */
  choice?: WorktreeChoice | null;
  onChoose?: (choice: WorktreeChoice | null) => void;
  disabled?: boolean;
  /** In the box's own toolbar on a phone: just its mark, for the room; its list names the branch. */
  compact?: boolean;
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
  // Both lists load with the composer and stay cached per folder, so the picker opens on the last answer and
  // re-reads them behind it (`openPicker`) instead of starting from a spinner.
  const branchesKey = ["branches", hostId ?? null, cwd];
  const worktreesKey = ["worktrees", hostId ?? null, cwd];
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
    enabled: cwd !== null,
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
  const linked =
    threadId !== null
      ? worktree === null
        ? null
        : lastPathSegment(worktree)
      : choice
        ? choice.isNew
          ? `${choice.name} (new)`
          : lastPathSegment(choice.name)
        : null;
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["branches", hostId ?? null] });
    void client.invalidateQueries({ queryKey: ["worktrees", hostId ?? null] });
  };

  const switchTo = async (name: string) => {
    if (cwd === null || name === current) return;
    setOpen(false);
    setSwitching(true);
    const undo = await patch<Branches>(branchesKey, (old) => ({ ...old, current: name }));
    try {
      toast.success(await api.switchBranch(cwd, name, false, hostId));
    } catch (cause) {
      undo();
      toast.error(`Could not switch to ${name}`, { description: messageOf(cause) });
    } finally {
      setSwitching(false);
      refresh();
    }
  };

  /** Moves the open session into `target` (a folder, or a name for a new worktree). */
  const moveSession = async (target: string, label: string, force = false) => {
    if (threadId === null) return;
    setOpen(false);
    setSwitching(true);
    try {
      const done = await api.switchWorktree(threadId, target, base, force);
      if (done.kind === "uncommitted") {
        setAsking({ ...switchQuestion(done.files, done.from, label), act: () => void moveSession(target, label, true) });
      } else {
        toast.success(done.label === "main checkout" ? "Back in the main checkout" : `Moved to ${done.label}`);
      }
    } catch (cause) {
      toast.error("Could not switch worktree", { description: messageOf(cause) });
    } finally {
      setSwitching(false);
      refresh();
    }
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
  const newName = typed || (choice?.isNew ? choice.name : worktrees.data?.suggestedName) || "";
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
    try {
      const left = await api.inspectWorktree(row.folder, main, hostId);
      if (left.running) {
        toast.error(`“${left.running.title}” is in ${row.label}`, {
          description: "Switch it to another worktree, or stop it, first.",
        });
        return;
      }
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
              toast.error(`Could not remove ${row.label}`, { description: messageOf(cause) });
            })
            .finally(refresh);
          if (choice && !choice.isNew && choice.name === row.folder) onChoose?.(null);
        },
      });
    } catch (cause) {
      toast.error(`Could not look at ${row.label}`, { description: messageOf(cause) });
    }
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

  const tabs: { id: Tab; label: string; count: number | null }[] = [
    { id: "worktrees", label: "Worktrees", count: worktrees.data ? rows.length : null },
    { id: "branches", label: "Branches", count: branches.data ? branches.data.local.length : null },
  ];

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) {
            if (branches.isStale) void branches.refetch();
            if (worktrees.isStale) void worktrees.refetch();
          } else {
            setQuery("");
            setDraft("");
          }
        }}
      >
        <PopoverTrigger asChild disabled={disabled || cwd === null}>
          <ComposerChip
            tone="strip"
            className={compact ? "shrink px-1.5" : undefined}
            aria-label={`Branch: ${current ?? "none"}${linked ? `, worktree ${linked}` : ""}`}
          >
            {switching ? (
              <Spinner className="size-[13px] shrink-0" />
            ) : (
              <GitBranch aria-hidden className="size-[13px] shrink-0" />
            )}
            <span className={cn("max-w-36 truncate", compact && "hidden")}>{current ?? (branches.isError ? "No repository" : "Branch")}</span>
            {linked && !compact ? (
              <>
                <span className="opacity-60">·</span>
                <FolderGit2 aria-hidden className="size-[11px] shrink-0 opacity-75" />
                <span className="max-w-28 truncate opacity-85">{linked}</span>
              </>
            ) : null}
            {compact ? null : <ChevronDown aria-hidden className="size-[11px] opacity-70" />}
          </ComposerChip>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          side="top"
          collisionPadding={8}
          className="flex w-[360px] flex-col overflow-hidden p-0"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            searchRef.current?.focus();
          }}
        >
          <div className="flex items-center gap-1.5 px-2 pt-2">
            {repo ? (
              <div role="tablist" aria-label="Show" className="flex flex-1 gap-0.5 rounded-lg bg-muted p-0.5">
                {tabs.map(({ id, label, count }) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={showing === id}
                    onClick={() => {
                      setTab(id);
                      setQuery("");
                      searchRef.current?.focus();
                    }}
                    className={cn(
                      "flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md text-xs font-medium outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      showing === id
                        ? "bg-popover text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {id === "worktrees" ? (
                      <FolderGit2 aria-hidden className="size-[13px]" />
                    ) : (
                      <GitBranch aria-hidden className="size-[13px]" />
                    )}
                    {label}
                    {count !== null ? <span className="text-[12px] tabular-nums opacity-60">{count}</span> : null}
                  </button>
                ))}
              </div>
            ) : (
              <span className="flex-1 px-1 text-xs font-medium text-muted-foreground">Branches</span>
            )}
            <button
              type="button"
              aria-label="Refresh"
              title="Refresh"
              onClick={refresh}
              className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
            >
              <RefreshCw aria-hidden className={cn("size-[13px]", fetching && "animate-spin")} />
            </button>
          </div>

          <Command
            key={showing}
            defaultValue={
              showing === "worktrees"
                ? chosenRow
                  ? `worktree ${chosenRow.folder}`
                  : undefined
                : current === null
                  ? undefined
                  : `branch ${current}`
            }
            className="rounded-none"
          >
            <CommandInput
              ref={searchRef}
              placeholder={showing === "worktrees" ? "Search worktrees" : "Search branches"}
              aria-label={showing === "worktrees" ? "Search worktrees" : "Search branches"}
              value={query}
              onValueChange={setQuery}
            />
            <CommandList className="max-h-[300px]">
              <CommandEmpty className="py-6 text-center text-xs text-subtle-foreground">
                {showing === "worktrees" ? "No worktree matches." : "No branch matches."}
              </CommandEmpty>
              {showing === "worktrees" ? (
                <CommandGroup>
                  {worktrees.isPending ? (
                    <CommandItem disabled value="loading worktrees" className="text-xs text-subtle-foreground">
                      <Spinner className="size-[13px]" /> Looking at the worktrees…
                    </CommandItem>
                  ) : null}
                  {worktrees.isError ? (
                    <CommandItem disabled value="worktrees failed" className="text-xs whitespace-normal text-subtle-foreground">
                      {messageOf(worktrees.error)}
                    </CommandItem>
                  ) : null}
                  {rows.map((row) => {
                    const chosen = isChosen(row);
                    return (
                      <CommandItem
                        key={row.folder}
                        value={`worktree ${row.folder}`}
                        keywords={[row.label, row.branch ?? "", row.main ? "main checkout" : ""]}
                        onSelect={() => pickWorktree(row)}
                        className="group/worktree gap-2.5"
                      >
                        <span
                          className={cn(
                            "flex size-7 shrink-0 items-center justify-center rounded-md border",
                            chosen ? "border-ring/40 bg-row-active text-foreground" : "bg-muted/50 text-muted-foreground",
                            row.missing && "border-destructive/40 text-destructive",
                          )}
                        >
                          {row.missing ? (
                            <TriangleAlert aria-hidden className="size-[14px] text-current" />
                          ) : row.main ? (
                            <House aria-hidden className="size-[14px] text-current" />
                          ) : (
                            <FolderGit2 aria-hidden className="size-[14px] text-current" />
                          )}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className={cn("truncate", chosen && "font-medium", row.missing && "line-through opacity-70")}>
                              {row.main ? "Main checkout" : row.label}
                            </span>
                            {row.sessions.length > 0 ? (
                              <span
                                title={row.sessions.map((session) => session.title).join("\n")}
                                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 text-[11.5px] text-muted-foreground"
                              >
                                <MessageSquare aria-hidden className="size-[10px] text-current" />
                                {row.sessions.length}
                              </span>
                            ) : null}
                          </span>
                          <span className="flex min-w-0 items-center gap-1 text-[12px] text-subtle-foreground">
                            {row.missing ? (
                              <span className="text-destructive">Folder missing</span>
                            ) : (
                              <>
                                <GitBranch aria-hidden className="size-[11px] text-current" />
                                <span className="truncate font-mono">{row.branch ?? "detached HEAD"}</span>
                              </>
                            )}
                          </span>
                        </span>
                        {!row.main && !row.current ? (
                          <button
                            type="button"
                            aria-label={`Remove worktree ${row.label}`}
                            title="Remove worktree"
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation();
                              void askRemove(row);
                            }}
                            className="hidden size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive group-hover/worktree:flex group-data-[selected=true]/worktree:flex"
                          >
                            <Trash2 aria-hidden className="size-[13px] text-current" />
                          </button>
                        ) : null}
                        {chosen ? <Check aria-hidden className="size-[15px] text-foreground" /> : null}
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              ) : (
                <CommandGroup>
                  {branches.isError ? (
                    <CommandItem disabled value="no repository" className="text-xs whitespace-normal text-subtle-foreground">
                      {messageOf(branches.error)}
                    </CommandItem>
                  ) : null}
                  {(branches.data?.local ?? []).map((name) => {
                    const other = elsewhere.get(name);
                    return (
                      <CommandItem
                        key={name}
                        value={`branch ${name}`}
                        onSelect={() => (other ? pickWorktree(other) : void switchTo(name))}
                      >
                        <GitBranch aria-hidden className="size-[14px]" />
                        <span className={cn("min-w-0 flex-1 truncate font-mono text-[13px]", name === current && "font-medium")}>
                          {name}
                        </span>
                        {other ? (
                          <span
                            title={`Checked out in ${other.main ? "the main checkout" : other.label}; picking it opens that worktree`}
                            className="inline-flex max-w-32 shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 text-[11.5px] text-muted-foreground"
                          >
                            <FolderGit2 aria-hidden className="size-[10px] text-current" />
                            <span className="truncate">{other.main ? "main checkout" : other.label}</span>
                          </span>
                        ) : null}
                        {name === current ? <Check aria-hidden className="size-[15px] text-foreground" /> : null}
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              )}
            </CommandList>
          </Command>

          {showing === "branches" && repo ? (
            <p className="border-t px-3 py-2 text-[12px] text-subtle-foreground">
              Picking a branch checks it out in {hereLabel}.
            </p>
          ) : null}

          {showing === "worktrees" && worktrees.data ? (
            <div className="flex flex-col gap-2 border-t bg-muted/30 p-2.5">
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <Plus aria-hidden className="size-[13px] text-muted-foreground" />
                New worktree
              </div>
              {worktrees.data.cannotCreate !== null ? (
                <p className="text-[12px] text-subtle-foreground">{worktrees.data.cannotCreate}</p>
              ) : (
                <>
                  <form
                    className="flex items-center gap-1.5"
                    onSubmit={(event) => {
                      event.preventDefault();
                      createNew();
                    }}
                  >
                    <Input
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      placeholder={(choice?.isNew ? choice.name : worktrees.data.suggestedName) || "name"}
                      aria-label="New worktree name"
                      aria-invalid={typedProblem !== null || undefined}
                      spellCheck={false}
                      autoComplete="off"
                      className="h-7 flex-1 px-2 font-mono text-[13px] md:text-[13px]"
                    />
                    <Button type="submit" size="sm" disabled={!canCreate} className="h-7 px-2.5 text-xs">
                      {threadId === null ? "Use" : "Move here"}
                    </Button>
                  </form>
                  <div className="flex items-center gap-1.5 text-[12px] text-subtle-foreground">
                    <span className="me-auto">
                      {typedProblem !== null ? (
                        <span className="text-destructive">{typedProblem}</span>
                      ) : (
                        "Branch from"
                      )}
                    </span>
                    {typedProblem === null ? (
                      <div role="radiogroup" aria-label="Branch from" className="flex gap-0.5 rounded-md bg-muted p-0.5">
                        {(["main", "current"] as const).map((value) => (
                          <button
                            key={value}
                            type="button"
                            role="radio"
                            aria-checked={base === value}
                            onClick={() => {
                              setBase(value);
                              if (choice?.isNew) onChoose?.({ ...choice, base: value });
                            }}
                            className={cn(
                              "rounded px-1.5 py-0.5 outline-none focus-visible:ring-1 focus-visible:ring-ring",
                              base === value ? "bg-popover text-foreground shadow-sm": "hover:text-foreground",
                            )}
                          >
                            {BASE_LABEL[value]}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </>
              )}
            </div>
          ) : null}
        </PopoverContent>
      </Popover>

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
