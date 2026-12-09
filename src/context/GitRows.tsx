import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, GitBranch, GitPullRequest, Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import type { Branches } from "@/runtime/api";
import { api } from "@/runtime/api";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Input } from "@/ui/input";
import { PanelRow } from "@/ui/panel";
import { Textarea } from "@/ui/textarea";

/**
 * The two git actions the old app kept beside commit and push: which branch this folder is on, and opening a pull
 * request for it. Both are the host's own (`git.branches`, `git.switch`, `git.createPr`), so `gh` and `git` decide
 * what happens; this file draws the rows and says what went wrong.
 */

export function BranchRow({ cwd, branch, onSwitched }: { cwd: string; branch: string | null; onSwitched: () => void }) {
  const [switching, setSwitching] = useState(false);
  const branches = useQuery<Branches>({ queryKey: ["branches", cwd], queryFn: () => api.branches(cwd), staleTime: 15_000 });

  const switchTo = async (name: string) => {
    setSwitching(true);
    try {
      const now = await api.switchBranch(cwd, name, false);
      toast.success(now);
      onSwitched();
    } catch (cause) {
      toast.error(`Could not switch to ${name}`, { description: messageOf(cause) });
    } finally {
      setSwitching(false);
      void branches.refetch();
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="flex h-[26px] w-full min-w-0 items-center gap-2 rounded-[6px] px-2 text-left text-[12.5px] outline-none transition-colors hover:bg-row-hover focus-visible:bg-row-hover">
            {switching ? <Loader2 aria-hidden className="size-[14px] shrink-0 animate-spin text-muted-foreground" /> : <GitBranch aria-hidden className="size-[14px] shrink-0 text-muted-foreground" />}
            <span className="min-w-0 flex-1 truncate text-foreground">{branch ?? "Detached HEAD"}</span>
            <ChevronDown aria-hidden className="size-3 shrink-0 text-subtle-foreground" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-[300px] min-w-[220px] overflow-y-auto">
          <DropdownMenuLabel className="text-[10.5px] font-semibold text-subtle-foreground uppercase">Branches</DropdownMenuLabel>
          {(branches.data?.local ?? []).map((name) => (
            <DropdownMenuItem key={name} onSelect={() => void switchTo(name)}>
              <Check aria-hidden className={name === branch ? "size-3.5 shrink-0" : "size-3.5 shrink-0 opacity-0"} />
              <span className="min-w-0 truncate">{name}</span>
            </DropdownMenuItem>
          ))}
          {branches.isSuccess && (branches.data?.local.length ?? 0) === 0 ? (
            <DropdownMenuItem disabled>No branches yet</DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void branches.refetch()}>Refresh</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A pull request for this folder's branch: the title and body are yours to write, and the URL comes back as a toast. */
export function CreatePrRow({ cwd, threadId }: { cwd: string; threadId: string | null }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);

  const create = async () => {
    if (title.trim() === "") return;
    setBusy(true);
    try {
      const url = await api.createPr(cwd, title.trim(), body, threadId ?? undefined);
      toast.success("Pull request opened", { description: url });
      setOpen(false);
      setTitle("");
      setBody("");
    } catch (cause) {
      toast.error("Could not open the pull request", { description: messageOf(cause) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PanelRow onClick={() => setOpen(true)}>
        <GitPullRequest aria-hidden className="size-[14px] shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-foreground">Create pull request…</span>
      </PanelRow>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-[520px] max-w-[92vw]">
          <DialogHeader>
            <DialogTitle>Create a pull request</DialogTitle>
            <DialogDescription>The branch must be pushed first; `gh` opens the request in this repository.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Input aria-label="Pull request title" placeholder="Title" value={title} onChange={(event) => setTitle(event.target.value)} />
            <Textarea aria-label="Pull request body" placeholder="What changed, and why" rows={6} value={body} onChange={(event) => setBody(event.target.value)} />
          </div>
          <DialogFooter>
            <button
              type="button"
              disabled={busy || title.trim() === ""}
              onClick={() => void create()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-[12.5px] font-medium text-primary-foreground outline-none transition-colors hover:bg-primary-hover disabled:pointer-events-none disabled:opacity-40"
            >
              {busy ? <Loader2 aria-hidden className="size-3.5 animate-spin" /> : null}
              Create pull request
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
