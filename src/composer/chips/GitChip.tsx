import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, FolderGit2, GitBranch, House, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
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
  CommandSeparator,
} from "@/ui/command";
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

const BASE_LABEL: Record<WorktreeBase, string> = { main: "Default branch", current: "Current commit" };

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
}) {
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [query, setQuery] = useState("");
  const [base, setBase] = useState<WorktreeBase>(choice?.base ?? "main");
  const [asking, setAsking] = useState<Asking | null>(null);
  const client = useQueryClient();
  const branches = useQuery<Branches>({
    queryKey: ["branches", hostId ?? null, cwd],
    queryFn: () => api.branches(cwd ?? "", hostId),
    enabled: cwd !== null,
    staleTime: 15_000,
  });
  const worktrees = useQuery<WorktreeList>({
    queryKey: ["worktrees", hostId ?? null, cwd],
    queryFn: () => api.worktrees(cwd ?? "", hostId),
    enabled: cwd !== null && open,
    staleTime: 5_000,
  });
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
    try {
      toast.success(await api.switchBranch(cwd, name, false, hostId));
    } catch (cause) {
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

  const typed = query.trim();
  const typedProblem = nameProblem(typed);
  const newName = typed || (choice?.isNew ? choice.name : worktrees.data?.suggestedName) || "";
  const createNew = () => {
    if (typedProblem !== null || newName === "") return;
    setQuery("");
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
          void api
            .removeWorktree(row.folder, main, left.files > 0, hostId)
            .then((message) => toast.success(message))
            .catch((cause: unknown) => toast.error(`Could not remove ${row.label}`, { description: messageOf(cause) }))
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

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQuery("");
        }}
      >
        <PopoverTrigger asChild disabled={disabled || cwd === null}>
          <ComposerChip
            tone="strip"
            aria-label={`Branch: ${current ?? "none"}${linked ? `, worktree ${linked}` : ""}`}
          >
            {switching ? (
              <Spinner className="size-[13px] shrink-0" />
            ) : (
              <GitBranch aria-hidden className="size-[13px] shrink-0" />
            )}
            <span className="max-w-36 truncate">{current ?? (branches.isError ? "No repository" : "Branch")}</span>
            {linked ? (
              <>
                <span className="opacity-60">·</span>
                <FolderGit2 aria-hidden className="size-[11px] shrink-0 opacity-75" />
                <span className="max-w-28 truncate opacity-85">{linked}</span>
              </>
            ) : null}
            <ChevronDown aria-hidden className="size-[11px] opacity-70" />
          </ComposerChip>
        </PopoverTrigger>
        <PopoverContent align="start" side="top" collisionPadding={8} className="w-[340px] p-0">
          <Command defaultValue={current === null ? undefined : `branch ${current}`}>
            <CommandInput
              placeholder="Search branches & worktrees"
              aria-label="Search branches and worktrees"
              value={query}
              onValueChange={setQuery}
            />
            <CommandList className="max-h-[360px]">
              <CommandEmpty className="py-3 text-center text-xs text-subtle-foreground">Nothing matches.</CommandEmpty>
              {/* A worktree needs a repository; offering one in a plain folder would only fail. */}
              {!branches.isError ? (
                <CommandGroup heading="Worktrees">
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
                  {(worktrees.data?.worktrees ?? []).map((row) => (
                    <CommandItem
                      key={row.folder}
                      value={`worktree ${row.label} ${row.branch ?? ""} ${row.folder}`}
                      onSelect={() => pickWorktree(row)}
                      className={cn("group/worktree", row.missing && "opacity-60")}
                    >
                      {row.main ? (
                        <House aria-hidden className="size-[15px]" />
                      ) : (
                        <FolderGit2 aria-hidden className="size-[15px]" />
                      )}
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate">{row.main ? "Main checkout" : row.label}</span>
                        <span className="truncate text-[11px] text-subtle-foreground">
                          {row.missing ? "folder missing" : (row.branch ?? "detached")}
                          {row.sessions.length > 0
                            ? ` · ${row.sessions.length} session${row.sessions.length === 1 ? "" : "s"}`
                            : ""}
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
                          className="hidden size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-row-hover hover:text-destructive group-hover/worktree:flex group-data-[selected=true]/worktree:flex"
                        >
                          <Trash2 aria-hidden className="size-[13px]" />
                        </button>
                      ) : null}
                      {isChosen(row) ? <Check aria-hidden className="size-[15px]" /> : null}
                    </CommandItem>
                  ))}
                  {worktrees.data ? (
                    <CommandItem
                      forceMount
                      value={`new worktree ${typed}`}
                      disabled={worktrees.data.cannotCreate !== null || typedProblem !== null}
                      onSelect={createNew}
                    >
                      <Plus aria-hidden className="size-[15px]" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate">
                          {threadId === null ? "Start in new worktree " : "Move to new worktree "}
                          <span className="font-medium">{newName}</span>
                        </span>
                        <span className="truncate text-[11px] whitespace-normal text-subtle-foreground">
                          {worktrees.data.cannotCreate ??
                            typedProblem ??
                            (typed ? `from ${BASE_LABEL[base].toLowerCase()}` : "Type to name it")}
                        </span>
                      </span>
                      {choice?.isNew ? <Check aria-hidden className="size-[15px]" /> : null}
                    </CommandItem>
                  ) : null}
                  {worktrees.data && worktrees.data.cannotCreate === null ? (
                    <div className="flex items-center gap-1 px-2 pt-1 pb-1.5 text-[11px] text-subtle-foreground">
                      <span className="me-auto">New worktrees branch from</span>
                      {(["main", "current"] as const).map((value) => (
                        <button
                          key={value}
                          type="button"
                          aria-pressed={base === value}
                          onClick={() => {
                            setBase(value);
                            if (choice?.isNew) onChoose?.({ ...choice, base: value });
                          }}
                          className={cn(
                            "rounded-md px-1.5 py-0.5 outline-none focus-visible:ring-1 focus-visible:ring-ring",
                            base === value ? "bg-row-active text-foreground" : "hover:text-foreground",
                          )}
                        >
                          {BASE_LABEL[value]}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </CommandGroup>
              ) : null}
              <CommandSeparator />
              <CommandGroup heading="Branches">
                {branches.isError ? (
                  <CommandItem disabled value="no repository" className="text-xs whitespace-normal text-subtle-foreground">
                    {messageOf(branches.error)}
                  </CommandItem>
                ) : null}
                {(branches.data?.local ?? []).map((name) => (
                  <CommandItem key={name} value={`branch ${name}`} onSelect={() => void switchTo(name)}>
                    <GitBranch aria-hidden className="size-[15px]" />
                    <span className="min-w-0 flex-1 truncate">{name}</span>
                    {name === current ? <Check aria-hidden className="size-[15px]" /> : null}
                  </CommandItem>
                ))}
              </CommandGroup>
              <CommandSeparator />
              <CommandGroup>
                <CommandItem value="refresh branches worktrees" onSelect={refresh}>
                  <RefreshCw
                    aria-hidden
                    className={cn("size-[15px]", (branches.isFetching || worktrees.isFetching) && "animate-spin")}
                  />
                  Refresh
                </CommandItem>
              </CommandGroup>
            </CommandList>
          </Command>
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
