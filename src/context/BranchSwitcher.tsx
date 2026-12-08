import { Check, ChevronDown, GitBranch, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import type { GitStatus } from "@/protocol/GitStatus";
import { api, type Branches } from "@/runtime/api";
import { cn } from "@/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";

/**
 * The branch the folder is on, and a list to move to another one. Branches are read when the list opens: a
 * checkout elsewhere leaves nothing stale to show.
 */

export interface BranchSwitcherProps {
  cwd: string;
  status: GitStatus;
  onChanged: () => void;
}

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function BranchSwitcher({ cwd, status, onChanged }: BranchSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState<Branches | null>(null);
  const [filter, setFilter] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    api.branches(cwd).then(setBranches, (cause: unknown) => setError(reason(cause)));
  };

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setError(null);
    setFilter("");
    setNewBranch("");
    load();
  };

  const checkout = (branch: string, create: boolean) => {
    setBusy(true);
    api.switchBranch(cwd, branch, create).then(
      (summary) => {
        setBusy(false);
        setOpen(false);
        toast.success(summary);
        onChanged();
      },
      (cause: unknown) => {
        setBusy(false);
        setError(reason(cause));
      },
    );
  };

  const query = filter.trim().toLowerCase();
  const local = (branches?.local ?? []).filter((branch) => branch.toLowerCase().includes(query));

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex h-6 w-full min-w-0 items-center gap-1 rounded-md px-1 text-left outline-none",
            "hover:bg-accent focus-visible:ring-[2px] focus-visible:ring-ring/50",
          )}
          aria-label={`Branch ${status.branch ?? "none"}. Switch branch`}
        >
          <GitBranch aria-hidden="true" className="size-3 shrink-0 text-subtle-foreground" />
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{status.branch ?? "no branch"}</span>
          {status.ahead > 0 && <span className="text-[10px] text-subtle-foreground tabular-nums">↑{status.ahead}</span>}
          {status.behind > 0 && (
            <span className="text-[10px] text-subtle-foreground tabular-nums">↓{status.behind}</span>
          )}
          <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-subtle-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[248px] p-1.5">
        <input
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder="Find a branch"
          aria-label="Find a branch"
          className="mb-1 h-6 w-full rounded-md bg-inset px-2 text-xs text-foreground outline-none placeholder:text-subtle-foreground focus-visible:ring-[2px] focus-visible:ring-ring/50"
        />
        <div className="max-h-56 overflow-y-auto">
          {local.length === 0 ? (
            <p className="px-2 py-1 text-xs text-subtle-foreground">
              {branches === null ? "Reading branches…" : "No branch matches."}
            </p>
          ) : (
            <ul className="flex flex-col">
              {local.map((branch) => {
                const current = branch === status.branch;
                return (
                  <li key={branch}>
                    <button
                      type="button"
                      aria-current={current ? "true" : undefined}
                      disabled={busy || current}
                      onClick={() => checkout(branch, false)}
                      className={cn(
                        "flex h-6 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-xs outline-none",
                        "hover:bg-accent focus-visible:ring-[2px] focus-visible:ring-ring/50",
                        current ? "text-foreground" : "text-muted-foreground",
                        "disabled:pointer-events-none",
                      )}
                    >
                      <span className="flex size-3 shrink-0 items-center justify-center">
                        {current && <Check aria-hidden="true" className="size-3 text-foreground" />}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{branch}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div className="mt-1 flex items-center gap-1 border-t border-border/60 pt-1.5">
          <input
            value={newBranch}
            onChange={(event) => setNewBranch(event.target.value)}
            placeholder="New branch"
            aria-label="New branch name"
            className="h-6 min-w-0 flex-1 rounded-md bg-inset px-2 text-xs text-foreground outline-none placeholder:text-subtle-foreground focus-visible:ring-[2px] focus-visible:ring-ring/50"
          />
          <button
            type="button"
            aria-label="Create the branch and switch to it"
            disabled={busy || newBranch.trim().length === 0}
            onClick={() => checkout(newBranch.trim(), true)}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[2px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40"
          >
            <Plus aria-hidden="true" className="size-3.5" />
          </button>
        </div>
        {error !== null && <p className="mt-1 px-1.5 text-[10px] text-destructive">{error}</p>}
      </PopoverContent>
    </Popover>
  );
}
