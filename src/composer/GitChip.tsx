import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, FolderGit2, GitBranch, Loader2, RefreshCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { api, type Branches } from "@/runtime/api";
import { lastPathSegment } from "@/sessions/sessionList.logic";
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

import { ComposerChip } from "./ComposerChip";

/**
 * The branch & worktree chip, as the old composer had it: the folder's branch and, in a worktree, the worktree's
 * name. Its list switches the folder's branch; before a session starts it also decides whether the session gets a
 * worktree of its own.
 */
export function GitChip({
  cwd,
  worktree,
  onWorktree,
  disabled,
}: {
  /** The folder the session runs in, or the chosen project's; null before there is one. */
  cwd: string | null;
  /**
   * An open session's worktree folder (null when it runs in the project itself), or, before a session starts,
   * whether it will get one.
   */
  worktree: string | boolean | null;
  /** Only before a session starts: turns the new worktree on or off. */
  onWorktree?: (on: boolean) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const client = useQueryClient();
  const branches = useQuery<Branches>({
    queryKey: ["branches", cwd],
    queryFn: () => api.branches(cwd ?? ""),
    enabled: cwd !== null,
    staleTime: 15_000,
  });
  const current = branches.data?.current ?? null;
  const linked = typeof worktree === "string" ? lastPathSegment(worktree) : worktree === true ? "new worktree" : null;

  const switchTo = async (name: string) => {
    if (cwd === null || name === current) return;
    setOpen(false);
    setSwitching(true);
    try {
      toast.success(await api.switchBranch(cwd, name, false));
    } catch (cause) {
      toast.error(`Could not switch to ${name}`, { description: messageOf(cause) });
    } finally {
      setSwitching(false);
      void client.invalidateQueries({ queryKey: ["branches", cwd] });
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild disabled={disabled || cwd === null}>
        <ComposerChip aria-label={`Branch: ${current ?? "none"}${linked ? `, worktree ${linked}` : ""}`}>
          {switching ? (
            <Loader2 aria-hidden className="size-3.5 animate-spin text-muted-foreground" />
          ) : (
            <GitBranch aria-hidden className="size-3.5 text-muted-foreground" />
          )}
          <span className="max-w-36 truncate">{current ?? (branches.isError ? "No repository" : "Branch")}</span>
          {linked ? (
            <>
              <span className="text-subtle-foreground">·</span>
              <FolderGit2 aria-hidden className="size-3 text-subtle-foreground" />
              <span className="max-w-24 truncate text-muted-foreground">{linked}</span>
            </>
          ) : null}
          <ChevronDown aria-hidden className="size-3 text-subtle-foreground" />
        </ComposerChip>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" collisionPadding={8} className="w-[300px] p-0">
        <Command defaultValue={current ?? undefined}>
          <CommandInput placeholder="Search branches" aria-label="Search branches" />
          <CommandList className="max-h-[300px]">
            <CommandEmpty className="py-3 text-center text-xs text-subtle-foreground">No branches match.</CommandEmpty>
            <CommandGroup heading="Branches">
              {branches.isError ? (
                <CommandItem disabled value="no repository" className="text-xs whitespace-normal text-subtle-foreground">
                  {messageOf(branches.error)}
                </CommandItem>
              ) : null}
              {(branches.data?.local ?? []).map((name) => (
                <CommandItem key={name} value={name} onSelect={() => void switchTo(name)}>
                  <GitBranch aria-hidden className="size-3.5" />
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  {name === current ? <Check aria-hidden className="size-3.5" /> : null}
                </CommandItem>
              ))}
            </CommandGroup>
            {/* A worktree needs a repository; offering one in a plain folder would only fail when the session starts. */}
            {onWorktree && typeof worktree === "boolean" && !branches.isError ? (
              <>
                <CommandSeparator />
                <CommandGroup heading="Worktree">
                  <CommandItem value="new worktree" onSelect={() => onWorktree(!worktree)}>
                    <FolderGit2 aria-hidden className="size-3.5" />
                    <span className="min-w-0 flex-1 truncate">Start in a new worktree</span>
                    {worktree ? <Check aria-hidden className="size-3.5" /> : null}
                  </CommandItem>
                </CommandGroup>
              </>
            ) : null}
            <CommandSeparator />
            <CommandGroup>
              <CommandItem value="refresh branches" onSelect={() => void branches.refetch()}>
                <RefreshCw aria-hidden className="size-3.5" />
                Refresh
              </CommandItem>
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
